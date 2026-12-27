"""Bound a short-lived CLI query, including synchronous I/O and descendants."""
import math
import os
import signal
import select
import sys
import threading
import time


def output_closed(fd):
    # Darwin needs POLLOUT to report a disconnected pipe. stdin may
    # legitimately be /dev/null and a detached listener may start under init.
    poll = select.poll()
    poll.register(fd, select.POLLOUT)
    return any(flags & (select.POLLERR | select.POLLHUP) for _, flags in poll.poll(0))


def timeout_seconds(name, default):
    value = float(os.environ.get(name, default))
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f'{name} must be a positive finite number')
    return value


def guarded_main(worker, timeout, message):
    """Run the worker in a private session; the caller remains its watchdog.

    A timer in the worker alone cannot interrupt a blocked native call. Keep the
    watchdog outside the worker group and also observe the original caller, so
    killing a Node/shell caller (even SIGKILL) does not strand a query.
    """
    parent = os.getppid()
    deadline = time.monotonic() + timeout
    interrupted = None

    def interrupt(signum, _frame):
        nonlocal interrupted
        interrupted = signum

    signals = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    old_handlers = {sig: signal.signal(sig, interrupt) for sig in signals}
    read_fd, write_fd = os.pipe()
    try:
        guard_pid = os.getpid()
        pid = os.fork()
        if pid == 0:
            os.close(read_fd)
            # No descendants may start before the private group exists.
            os.setsid()
            for sig in signals:
                signal.signal(sig, signal.SIG_DFL)
            # Also cover SIGKILL of the watchdog itself (e.g. an outer
            # caller's timeout). The external watchdog remains authoritative
            # when the worker is blocked inside native code.
            def watch_guard():
                while os.getppid() == guard_pid and time.monotonic() < deadline + 2:
                    time.sleep(0.1)
                os.killpg(os.getpgrp(), signal.SIGKILL)

            threading.Thread(target=watch_guard, daemon=True).start()
            try:
                code = worker()
            except SystemExit as error:
                code = error.code
                if not isinstance(code, int) and code is not None:
                    print(code, file=sys.stderr)
                    code = 1
            except BaseException:
                import traceback
                traceback.print_exc()
                code = 1
            finally:
                sys.stdout.flush()
                sys.stderr.flush()
            # Report the exit code but hold the group's PID until the
            # watchdog has cleaned every descendant. Never signal a reaped,
            # potentially recycled PID. The pipe is non-inheritable.
            os.write(write_fd, bytes([(code or 0) & 255]))
            while True:
                signal.pause()

        os.close(write_fd)
        write_fd = None
        os.set_blocking(read_fd, False)
        completion = select.poll()
        completion.register(read_fd, select.POLLIN | select.POLLHUP | select.POLLERR)

        def kill_and_reap():
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                # The worker may not yet have called setsid().
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            end = time.monotonic() + 1
            delay = 0.001
            while time.monotonic() < end:
                done, status = os.waitpid(pid, os.WNOHANG)
                if done:
                    return status
                time.sleep(delay)
                delay = min(0.02, delay * 2)
            return None

        while True:
            if interrupted or os.getppid() != parent or parent == 1 or time.monotonic() >= deadline:
                kill_and_reap()
                print(message, file=sys.stderr, flush=True)
                return 128 + interrupted if interrupted else 124
            # Wake on the worker's exit receipt instead of imposing a
            # 50ms polling floor on every short query. Keep the same bounded
            # parent/deadline observation interval.
            if not completion.poll(min(50, max(0, math.ceil((deadline - time.monotonic()) * 1000)))):
                continue
            try:
                result = os.read(read_fd, 1)
            except BlockingIOError:
                continue
            # A byte means normal completion; EOF means the worker crashed.
            # In both cases kill before reaping, while PID ownership is certain.
            status = kill_and_reap()
            if result:
                return result[0]
            return 128 + os.WTERMSIG(status) if status is not None and os.WIFSIGNALED(status) else 1
    finally:
        os.close(read_fd)
        if write_fd is not None:
            os.close(write_fd)
        for sig, handler in old_handlers.items():
            signal.signal(sig, handler)
