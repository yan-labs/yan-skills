"""Serialize cold misses in gh's credential-aware HTTP cache across waiters."""
import fcntl
import hashlib
import os
from pathlib import Path
import sys

root = Path(sys.argv[1]) / '.gh-probe-locks'
root.mkdir(mode=0o700, exist_ok=True, parents=True)
route = sys.argv[2]
# A bounded lock table avoids accumulating files for old GitHub run IDs.
slot = hashlib.sha256(route.encode()).hexdigest()[:2]
with (root / slot).open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    # Keep the descriptor across exec so cancellation releases the lock together
    # with the request, including when the caller aborts while waiting for it.
    os.set_inheritable(lock.fileno(), True)
    os.execvp('gh', ['gh', 'api', '--cache', '90s', route])
