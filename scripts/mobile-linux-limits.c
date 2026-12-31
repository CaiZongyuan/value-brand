#include <errno.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

// loader-info.awk uses the offset of pokedata_workaround from _start. The pinned
// Termux loader has no symbol table. Its stub is at 0x2000000460, entry 0x2000000000.
const ssize_t offset_to_pokedata_workaround = 0x460;

static void limit(int resource, rlim_t maximum) {
    const struct rlimit bounds = { maximum, maximum };
    if (setrlimit(resource, &bounds)) _exit(125);
}

// PRoot virtualizes paths, but inherits the host UID and network permissions.
// Apply these limits before it forks the fixed Alpine program.
__attribute__((constructor)) static void restrict_process(void) {
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = { sizeof(filter) / sizeof(filter[0]), filter };
    if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
        prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program, 0, 0)) _exit(125);
    limit(RLIMIT_CPU, 5);
    limit(RLIMIT_FSIZE, 65536);
    limit(RLIMIT_AS, 256 * 1024 * 1024);
}
