"""Stable process birth identity without command arguments or environment."""
import ctypes
import json
import sys

pid = int(sys.argv[1])
if sys.platform == 'darwin':
    class ProcBsdInfo(ctypes.Structure):
        _fields_ = [(name, ctypes.c_uint32) for name in (
            'flags', 'status', 'xstatus', 'pid', 'ppid', 'uid', 'gid',
            'ruid', 'rgid', 'svuid', 'svgid', 'reserved')] + [
            ('comm', ctypes.c_char * 16), ('name', ctypes.c_char * 32),
            ('nfiles', ctypes.c_uint32), ('pgid', ctypes.c_uint32),
            ('pjobc', ctypes.c_uint32), ('tdev', ctypes.c_uint32),
            ('tpgid', ctypes.c_uint32), ('nice', ctypes.c_int32),
            ('start_sec', ctypes.c_uint64), ('start_usec', ctypes.c_uint64)]
    info = ProcBsdInfo()
    libc = ctypes.CDLL('/usr/lib/libproc.dylib')
    libc.proc_pidinfo.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int)
    libc.proc_pidinfo.restype = ctypes.c_int
    if libc.proc_pidinfo(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info)) != ctypes.sizeof(info) or info.pid != pid or not info.start_sec:
        sys.exit(1)
    print(json.dumps([info.start_sec, info.start_usec]))
elif sys.platform.startswith('linux'):
    with open(f'/proc/{pid}/stat', encoding='utf8') as f:
        stat = f.read().rsplit(')', 1)[1].split()
    with open('/proc/sys/kernel/random/boot_id', encoding='utf8') as f:
        boot = f.read().strip()
    print(json.dumps([boot, int(stat[19])]))
else:
    sys.exit(1)
