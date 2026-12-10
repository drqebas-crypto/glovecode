/*
 * hands-pyrun: locked-down python3 launcher for the opencode-hands daemon.
 *
 *   hands-pyrun TIMEOUT_S DIR PYARGS...
 *
 * Runs the python3 named at build time (HANDS_PYTHON, default /usr/bin/python3) -B -E -s PYARGS... with cwd DIR, as the calling user (the daemon reaches it with
 * `sudo -n -u hands_py`). Never runs as root, never installs setuid. Enforcement happens before exec and is
 * inherited by every descendant:
 *   - PR_SET_NO_NEW_PRIVS, then a seccomp-BPF filter (aarch64 or x86_64 builds, any other syscall ABI is killed; on x86_64 the x32 ABI is killed too) that makes
 *     socket/connect/bind/listen/accept/send*, io_uring, ptrace, bpf, mount family, namespaces, keyctl... fail with EPERM.
 *     socketpair() stays allowed (asyncio self-pipe); it cannot reach another process.
 *   - rlimits: CPU 30 s, address space 1 GiB, file size 10 MiB, no core, 128 fds, 64 processes.
 *   - cleared environment, stdin from /dev/null, every fd above 2 closed, umask 077.
 *   - own process group; wall-clock watchdog (TERM, 2 s grace, KILL); PDEATHSIG so killing the parent kills us;
 *     on exit the whole group is killed and leftovers are reported on stderr; files owned by this user in /tmp, /var/tmp and /dev/shm are removed.
 * Stop control: the caller keeps the helper's stdin open (a pipe); EOF on it (caller closed it, aborted or died) or SIGTERM
 * means "stop now": TERM to the python group, KILL after 2 s. No signal ever has to cross the uid boundary.
 * Exit status: the script's own, 128+N when killed by signal N, 124 on wall timeout, 125 on helper refusal/setup error.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <limits.h>
#include <poll.h>
#include <sys/signalfd.h>
#include <time.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef AUDIT_ARCH_AARCH64
#define AUDIT_ARCH_AARCH64 (EM_AARCH64 | __AUDIT_ARCH_64BIT | __AUDIT_ARCH_LE)
#endif
#ifndef AUDIT_ARCH_X86_64
#define AUDIT_ARCH_X86_64 (EM_X86_64 | __AUDIT_ARCH_64BIT | __AUDIT_ARCH_LE)
#endif
#if defined(__aarch64__)
#define HANDS_AUDIT_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define HANDS_AUDIT_ARCH AUDIT_ARCH_X86_64
#else
#error "hands-pyrun supports only aarch64 and x86_64"
#endif
/* Absolute path of the python3 to exec. Override with -DHANDS_PYTHON='"/usr/bin/python3.12"'. */
#ifndef HANDS_PYTHON
#define HANDS_PYTHON "/usr/bin/python3"
#endif

static const int DENY[] = {
#ifdef SYS_socket
    SYS_socket,
#endif
#ifdef SYS_connect
    SYS_connect,
#endif
#ifdef SYS_bind
    SYS_bind,
#endif
#ifdef SYS_listen
    SYS_listen,
#endif
#ifdef SYS_accept
    SYS_accept,
#endif
#ifdef SYS_accept4
    SYS_accept4,
#endif
#ifdef SYS_sendto
    SYS_sendto,
#endif
#ifdef SYS_sendmsg
    SYS_sendmsg,
#endif
#ifdef SYS_sendmmsg
    SYS_sendmmsg,
#endif
#ifdef SYS_socketcall
    SYS_socketcall,
#endif
#ifdef SYS_io_uring_setup
    SYS_io_uring_setup,
#endif
#ifdef SYS_io_uring_enter
    SYS_io_uring_enter,
#endif
#ifdef SYS_io_uring_register
    SYS_io_uring_register,
#endif
#ifdef SYS_ptrace
    SYS_ptrace,
#endif
#ifdef SYS_process_vm_readv
    SYS_process_vm_readv,
#endif
#ifdef SYS_process_vm_writev
    SYS_process_vm_writev,
#endif
#ifdef SYS_kcmp
    SYS_kcmp,
#endif
#ifdef SYS_bpf
    SYS_bpf,
#endif
#ifdef SYS_perf_event_open
    SYS_perf_event_open,
#endif
#ifdef SYS_userfaultfd
    SYS_userfaultfd,
#endif
#ifdef SYS_keyctl
    SYS_keyctl,
#endif
#ifdef SYS_add_key
    SYS_add_key,
#endif
#ifdef SYS_request_key
    SYS_request_key,
#endif
#ifdef SYS_mount
    SYS_mount,
#endif
#ifdef SYS_umount2
    SYS_umount2,
#endif
#ifdef SYS_move_mount
    SYS_move_mount,
#endif
#ifdef SYS_open_tree
    SYS_open_tree,
#endif
#ifdef SYS_fsopen
    SYS_fsopen,
#endif
#ifdef SYS_fsmount
    SYS_fsmount,
#endif
#ifdef SYS_pivot_root
    SYS_pivot_root,
#endif
#ifdef SYS_chroot
    SYS_chroot,
#endif
#ifdef SYS_unshare
    SYS_unshare,
#endif
#ifdef SYS_setns
    SYS_setns,
#endif
#ifdef SYS_reboot
    SYS_reboot,
#endif
#ifdef SYS_kexec_load
    SYS_kexec_load,
#endif
#ifdef SYS_init_module
    SYS_init_module,
#endif
#ifdef SYS_finit_module
    SYS_finit_module,
#endif
#ifdef SYS_delete_module
    SYS_delete_module,
#endif
#ifdef SYS_swapon
    SYS_swapon,
#endif
#ifdef SYS_swapoff
    SYS_swapoff,
#endif
#ifdef SYS_kexec_file_load
    SYS_kexec_file_load,
#endif
#ifdef SYS_iopl
    SYS_iopl,
#endif
#ifdef SYS_ioperm
    SYS_ioperm,
#endif
#ifdef SYS_modify_ldt
    SYS_modify_ldt,
#endif
};
#define NDENY (sizeof(DENY) / sizeof(DENY[0]))

static int sweep_cb(const char *p, const struct stat *st, int t, struct FTW *w) {
  (void)t;
  if (w->level > 0 && st->st_uid == geteuid()) remove(p);
  return 0;
}
static void sweep(void) {
  static const char *roots[] = {"/tmp", "/var/tmp", "/dev/shm"};
  for (size_t i = 0; i < sizeof roots / sizeof roots[0]; i++) nftw(roots[i], sweep_cb, 16, FTW_PHYS | FTW_DEPTH | FTW_MOUNT);
}

static pid_t child = -1;
static void die(const char *m) {
  dprintf(2, "hands-pyrun: %s\n", m);
  _exit(125);
}
static void install_filter(void) {
  struct sock_filter f[8 + NDENY * 2 + 2];
  size_t n = 0;
  f[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch));
  f[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, HANDS_AUDIT_ARCH, 1, 0);
  f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);
  f[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
#if defined(__x86_64__)
  /* x32 syscalls share AUDIT_ARCH_X86_64 and set bit 0x40000000 in the number; kill them so they cannot dodge the deny list. */
  f[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x40000000u, 0, 1);
  f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);
#endif
  for (size_t i = 0; i < NDENY; i++) {
    f[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (unsigned)DENY[i], 0, 1);
    f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM);
  }
  f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
  struct sock_fprog p = {.len = (unsigned short)n, .filter = f};
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) die("no_new_privs failed");
  if (syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, &p)) die("seccomp install failed");
}

static void lim(int r, rlim_t v) {
  struct rlimit l = {v, v};
  if (setrlimit(r, &l)) die("setrlimit failed");
}

static int bad_arg(const char *a) {
  if (strlen(a) > 2048 || strchr(a, '\n')) return 1;
  if (a[0] == '/') return 1;
  for (const char *p = a; (p = strstr(p, "..")) != NULL; p += 2)
    if ((p == a || p[-1] == '/') && (p[2] == '\0' || p[2] == '/')) return 1;
  return 0;
}

static char root_dir[PATH_MAX];

/* argv[0..n): python arguments. Same shapes the daemon allows; this is the real boundary. */
static int ok_pyargs(int n, char **a, const char *real_dir) {
  if (n < 1 || n > 40) return 0;
  for (int i = 0; i < n; i++)
    if (bad_arg(a[i])) return 0;
  if (!strcmp(a[0], "-m")) return n >= 2 && (!strcmp(a[1], "unittest") || !strcmp(a[1], "py_compile"));
  size_t L = strlen(a[0]);
  if (a[0][0] == '-' || L < 4 || strcmp(a[0] + L - 3, ".py")) return 0;
  char path[PATH_MAX], real[PATH_MAX];
  if (snprintf(path, sizeof path, "%s/%s", real_dir, a[0]) >= (int)sizeof path) return 0;
  if (!realpath(path, real)) return 0;
  size_t rl = strlen(root_dir);
  if (strncmp(real, root_dir, rl) || real[rl] != '/') return 0;
  struct stat st;
  if (stat(real, &st) || !S_ISREG(st.st_mode)) return 0;
  return 1;
}

static int rm_cb(const char *p, const struct stat *st, int t, struct FTW *w) {
  (void)t;
  if (w->level > 0 && st->st_uid == geteuid()) remove(p);
  return 0;
}

static long long now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

int main(int argc, char **argv) {
  if (argc < 4) die("usage: hands-pyrun TIMEOUT_S DIR PYARGS...");
  char *end;
  long tmo = strtol(argv[1], &end, 10);
  if (*end || tmo < 1 || tmo > 60) die("timeout must be 1..60");
  char real_dir[PATH_MAX];
  if (argv[2][0] != '/' || !realpath(argv[2], real_dir)) die("DIR must be an existing absolute path");
  static const char BASE[] = "/var/lib/hands-py/run-";
  if (strncmp(real_dir, BASE, sizeof BASE - 1)) die("DIR must be inside /var/lib/hands-py/run-*");
  {
    const char *slash = strchr(real_dir + sizeof BASE - 1, '/');
    size_t rl = slash ? (size_t)(slash - real_dir) : strlen(real_dir);
    if (rl <= sizeof BASE - 1) die("bad run directory");
    memcpy(root_dir, real_dir, rl);
    root_dir[rl] = 0;
  }
  if (!ok_pyargs(argc - 3, argv + 3, real_dir)) die("python arguments not allowed");
  if (chdir(real_dir)) die("cannot chdir to DIR");
  umask(077);
  int ctl = dup(0); /* the caller's stop pipe; EOF means stop */
  if (ctl < 0) die("cannot dup stdin");
  int nul = open("/dev/null", O_RDWR);
  if (nul < 0) die("cannot open /dev/null");
  dup2(nul, 0);
  for (int fd = 3; fd < 1024; fd++)
    if (fd != ctl) close(fd);
  lim(RLIMIT_CPU, 30);
  lim(RLIMIT_AS, 1073741824UL);
  lim(RLIMIT_FSIZE, 10485760UL);
  lim(RLIMIT_CORE, 0);
  lim(RLIMIT_NOFILE, 128);
  lim(RLIMIT_NPROC, 64);
  signal(SIGPIPE, SIG_IGN);
  sigset_t want, old;
  sigemptyset(&want);
  sigaddset(&want, SIGCHLD);
  sigaddset(&want, SIGTERM);
  sigaddset(&want, SIGINT);
  sigaddset(&want, SIGHUP);
  sigprocmask(SIG_BLOCK, &want, &old); /* blocked before fork: no signal can be lost */
  int sfd = signalfd(-1, &want, SFD_CLOEXEC | SFD_NONBLOCK);
  if (sfd < 0) die("signalfd failed");

  child = fork();
  if (child < 0) die("fork failed");
  if (child == 0) {
    close(ctl);
    close(sfd);
    sigprocmask(SIG_SETMASK, &old, NULL);
    setpgid(0, 0);
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    if (getppid() == 1) _exit(125);
    install_filter();
    char *py[argc + 6];
    int k = 0;
    py[k++] = "python3";
    py[k++] = "-B";
    py[k++] = "-E";
    py[k++] = "-s";
    for (int i = 3; i < argc; i++) py[k++] = argv[i];
    py[k] = NULL;
    char *env[] = {"PATH=/usr/bin:/bin", "LANG=C.UTF-8", "HOME=/nonexistent", "TMPDIR=/tmp", "PYTHONHASHSEED=0", NULL};
    if (HANDS_PYTHON[0] != '/') _exit(125); /* fail closed: never resolve relative to the run directory */
    execve(HANDS_PYTHON, py, env);
    _exit(125);
  }
  setpgid(child, child);
  prctl(PR_SET_PDEATHSIG, SIGKILL);
  long long deadline = now_ms() + tmo * 1000LL, kill_at = 0;
  int st = 0, status_set = 0, escalated = 0, ctl_open = 1;
  while (!status_set) {
    long long t = now_ms();
    long long next = escalated ? kill_at : deadline;
    int wait_ms = next > t ? (int)(next - t) : 0;
    struct pollfd p[2] = {{sfd, POLLIN, 0}, {ctl, POLLIN, 0}};
    int r = poll(p, ctl_open ? 2 : 1, wait_ms);
    if (r < 0 && errno != EINTR) break;
    if (r > 0 && (p[0].revents & POLLIN)) {
      struct signalfd_siginfo si;
      while (read(sfd, &si, sizeof si) == (ssize_t)sizeof si) {
        if (si.ssi_signo == SIGCHLD) {
          if (waitpid(child, &st, WNOHANG) == child) status_set = 1;
        } else if (!escalated) {
          kill(-child, SIGTERM);
          escalated = 1;
          kill_at = now_ms() + 2000;
        }
      }
      if (!status_set && waitpid(child, &st, WNOHANG) == child) status_set = 1;
    }
    if (!status_set && ctl_open && r > 0 && (p[1].revents & (POLLIN | POLLHUP | POLLERR))) {
      char b[256];
      ssize_t n = read(ctl, b, sizeof b);
      if (n == 0 || (n < 0 && errno != EINTR && errno != EAGAIN)) {
        ctl_open = 0;
        if (!escalated) {
          kill(-child, SIGTERM);
          escalated = 1;
          kill_at = now_ms() + 2000;
        }
      }
    }
    t = now_ms();
    if (!status_set && !escalated && t >= deadline) {
      kill(-child, SIGTERM);
      escalated = 1;
      kill_at = t + 2000;
    } else if (!status_set && escalated && t >= kill_at) {
      kill(-child, SIGKILL);
      kill_at = t + 500;
    }
  }
  int leftover = (kill(-child, 0) == 0);
  kill(-child, SIGKILL);
  usleep(20000);
  nftw(real_dir, rm_cb, 16, FTW_PHYS | FTW_DEPTH | FTW_MOUNT);
  sweep();
  if (leftover) dprintf(2, "\n[hands-pyrun] SHELL_LEFTOVER_KILLED: processes left behind were killed\n");
  if (!status_set) return 125;
  if (escalated) return 124;
  if (WIFEXITED(st)) return WEXITSTATUS(st);
  if (WIFSIGNALED(st)) return 128 + WTERMSIG(st);
  return 125;
}
