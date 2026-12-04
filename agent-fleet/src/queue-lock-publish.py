"""Atomically publish a complete lock directory without replacing even an empty lock."""
import ctypes
import errno
import os
import sys


def publish(source, target):
    libc = ctypes.CDLL(None, use_errno=True)
    src, dst = os.fsencode(source), os.fsencode(target)
    if sys.platform == 'darwin':
        rename = libc.renamex_np
        rename.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
        result = rename(src, dst, 0x00000004)  # RENAME_EXCL, <sys/stdio.h>
    elif sys.platform.startswith('linux'):
        rename = libc.renameat2
        rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
        result = rename(-100, src, -100, dst, 1)  # AT_FDCWD, RENAME_NOREPLACE
    else:
        raise OSError(errno.ENOSYS, 'exclusive directory rename unsupported')
    if result == 0:
        return 0
    error = ctypes.get_errno()
    if error in (errno.EEXIST, errno.ENOTEMPTY):
        return 1
    raise OSError(error, os.strerror(error))


if __name__ == '__main__':
    try:
        sys.exit(publish(sys.argv[1], sys.argv[2]))
    except (OSError, AttributeError) as error:
        print(f'queue lock publish: {error}', file=sys.stderr)
        sys.exit(2)
