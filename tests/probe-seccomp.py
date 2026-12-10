"""glovecode seccomp probe, run by tests/test-helper-arch.sh THROUGH hands-pyrun.
Modes (argv[1]):
  normal : plain python work incl. threads; proves glibc TLS (arch_prctl on x86_64) still works.
  deny   : socket() must fail with EPERM (deny list still active).
  x32    : x86_64 only. raw syscall(SYS_socket | 0x40000000) must be KILLED (SIGSYS), not EPERM.
"""
import ctypes, os, sys, threading, platform
mode = sys.argv[1]
libc = ctypes.CDLL(None, use_errno=True)
if mode == "normal":
    out = []
    t = threading.Thread(target=lambda: out.append(sum(range(1000))))
    t.start(); t.join()
    print("normal ok", platform.machine(), out[0])
elif mode == "deny":
    import socket
    try:
        socket.socket(); print("DENY-FAILED: socket allowed"); sys.exit(3)
    except OSError as e:
        print("deny ok errno", e.errno)
elif mode == "x32":
    if platform.machine() != "x86_64":
        print("x32 probe skipped on", platform.machine()); sys.exit(0)
    SYS_socket = 41
    libc.syscall.restype = ctypes.c_long
    r = libc.syscall(ctypes.c_long(SYS_socket | 0x40000000), 2, 1, 0)
    print("X32-NOT-KILLED r=%d" % r); sys.exit(4)
