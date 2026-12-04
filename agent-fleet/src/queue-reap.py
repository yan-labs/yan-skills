"""Release or dead-owner cleanup, serialized on the actual owner inode."""
import fcntl
import json
import os
import sys


def reap(lock, expected, release=False):
    try:
        # Open the directory and owner by fd: even if an older supervisor
        # replaces the pathname, these operations cannot unlink its new owner.
        directory = os.open(lock, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fd = os.open('owner.json', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
            with os.fdopen(fd) as owner:
                try:
                    fcntl.flock(owner, fcntl.LOCK_EX | (0 if release else fcntl.LOCK_NB))
                except BlockingIOError:
                    return
                if json.load(owner) != expected:
                    return
                if not os.path.samestat(os.fstat(owner.fileno()), os.stat('owner.json', dir_fd=directory)):
                    return
                if not os.path.samestat(os.fstat(directory), os.stat(lock)):
                    return
                # A crashed writer may leave an uncommitted generation-local
                # row. Only remove staging files belonging to this exact token.
                token = expected.get('token')
                if token:
                    for name in os.listdir(directory):
                        if name.startswith(f'row-{token}-') and name.endswith('.tmp'):
                            try:
                                os.unlink(name, dir_fd=directory)
                            except FileNotFoundError:
                                pass
                os.unlink('owner.json', dir_fd=directory)
                # An empty lock directory cannot be acquired by mkdir until
                # rmdir completes; never recursively remove a successor.
                if os.path.samestat(os.fstat(directory), os.stat(lock)):
                    os.rmdir(lock)
        finally:
            os.close(directory)
    except (OSError, ValueError):
        # Lost a race or an unexpected extra file exists: do not remove anything else.
        return


if __name__ == '__main__':
    reap(sys.argv[1], json.load(sys.stdin), release="--release" in sys.argv[2:])
