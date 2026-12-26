"""One Linux run. The controller sends a framed JSON credential over stdin.
Only the broker keeps the secret. Bash inherits the rest of stdin and the PID
of the process which validated sudo. No files or Git config are written.
"""
import json
import os
import shlex
import socket
import struct
import sys

CLIENT = """
import socket, sys
if sys.argv[2] == 'get':
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(5)
        s.connect(chr(0) + sys.argv[1])
        s.sendall(sys.stdin.buffer.read(131072))
        s.shutdown(socket.SHUT_WR)
        sys.stdout.buffer.write(s.makefile('rb').read())
"""

# sudo typically resets the environment. Pass the non-secret helper as Git
# options, keeping Git itself as the command authorized by sudoers.
WRAPPER = """
sudo() {
    local -a opts=()
    while (( $# )); do
        case "$1" in
            -u|-g|--user|--group) (( $# >= 2 )) || break; opts+=("$1" "$2"); shift 2 ;;
            -n|-H|-E|--non-interactive|--set-home|-u?*|--user=*|--group=*) opts+=("$1"); shift ;;
            --) opts+=("$1"); shift; break ;;
            *) break ;;
        esac
    done
    case "${1-}" in
        git|/usr/bin/git|/bin/git)
            command sudo "${opts[@]}" "$1" -c credential.helper= -c "credential.helper=$GIT_CONFIG_VALUE_1" -c http.followRedirects=false -c http.sslVerify=true "${@:2}" ;;
        *) command sudo "${opts[@]}" "$@" ;;
    esac
}
"""


def descendant(pid, owner):
    # A socket name is not a secret. Check a kernel-provided PID, including
    # helpers started under a different UID by sudo. Fail closed on hidepid.
    for _ in range(64):
        if pid == owner:
            return True
        if pid <= 1:
            return False
        with open('/proc/%d/stat' % pid, 'rb') as stat:
            pid = int(stat.read().rsplit(b') ', 1)[1].split()[1])
    return False


def serve(listener, owner, auth):
    listener.settimeout(1)
    while os.getppid() == owner:
        try:
            conn, _ = listener.accept()
        except socket.timeout:
            continue
        with conn:
            try:
                pid, _, _ = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                if not descendant(pid, owner):
                    continue
                conn.settimeout(3)
                with conn.makefile('rb') as request:
                    data = request.read(131072)
                fields = {}
                for line in data.split(b'\n'):
                    if not line:
                        break
                    key, _, value = line.partition(b'=')
                    if key in (b'host', b'protocol', b'username'):
                        if key in fields:
                            raise ValueError()
                        fields[key] = value
                host = fields.get(b'host', b'').lower()
                if host.endswith(b':443'):
                    host = host[:-4]
                login = auth['login'].encode()
                if (fields.get(b'protocol') == b'https' and host == auth['host'].encode()
                        and fields.get(b'username', login) == login and os.getppid() == owner):
                    conn.sendall(b'username=' + login + b'\npassword=' + auth['password'].encode() + b'\n\n')
                else:
                    conn.sendall(b'quit=true\n\n')
            except (OSError, ValueError, IndexError):
                continue


def main():
    if not sys.platform.startswith('linux'):
        sys.exit('Git authentication requires Linux and Python 3.')
    address = 'bm-git-' + os.urandom(16).hex()
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(chr(0) + address)
    listener.listen(8)
    # Read exactly the frame length. Buffered reads could swallow Bash input.
    size = int(sys.argv[1])
    data = bytearray()
    while len(data) < size:
        chunk = os.read(0, size - len(data))
        if not chunk:
            sys.exit(1)
        data.extend(chunk)
    auth = json.loads(data.decode())
    owner = os.getpid()
    if not os.fork():
        for fd in (0, 1, 2):
            os.close(fd)
        try:
            serve(listener, owner, auth)
        finally:
            os._exit(0)
    listener.close()
    helper = '!/usr/bin/python3 -I -c ' + shlex.quote(CLIENT) + ' ' + address
    config = [('credential.helper', ''), ('credential.helper', helper),
              ('http.followRedirects', 'false'), ('http.sslVerify', 'true')]
    os.environ['GIT_CONFIG_COUNT'] = str(len(config))
    os.environ['GIT_TERMINAL_PROMPT'] = '0'
    for i, (key, value) in enumerate(config):
        os.environ['GIT_CONFIG_KEY_%d' % i] = key
        os.environ['GIT_CONFIG_VALUE_%d' % i] = value
    # The script stays out of argv. For SSH, bash -s reads from the SSH channel.
    os.environ['BASH_FUNC_sudo%%'] = WRAPPER.strip()[len('sudo'):]
    flags = ['-s', '--'] if sys.argv[2] == 'remote' else []
    os.execvp('bash', ['bash'] + flags + sys.argv[3:])


main()
