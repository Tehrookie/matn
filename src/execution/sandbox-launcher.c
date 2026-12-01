#include <errno.h>
#include <linux/filter.h>
#include <linux/audit.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <sys/socket.h>
#include <unistd.h>
#include <string.h>

#if defined(__x86_64__)
#define NATIVE_AUDIT_ARCH AUDIT_ARCH_X86_64
#define NATIVE_SYSCALL_NUMBER \
  BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)), \
  BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x40000000, 0, 1), \
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA))
#elif defined(__aarch64__)
#define NATIVE_AUDIT_ARCH AUDIT_ARCH_AARCH64
#define NATIVE_SYSCALL_NUMBER BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr))
#else
#error Unsupported sandbox architecture
#endif

#define NATIVE_SYSCALLS_ONLY \
  BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)), \
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_AUDIT_ARCH, 1, 0), \
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)), \
  NATIVE_SYSCALL_NUMBER

#define DENY_SYSCALL(name) \
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_##name, 0, 1), \
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA))

#ifndef PYTHON_EXECUTABLE
#define PYTHON_EXECUTABLE "/opt/pypdf/bin/python"
#endif

static volatile sig_atomic_t sandbox_child = -1;
static volatile sig_atomic_t cancellation_started = 0;

static void forward_signal(int signal_number) {
  if (sandbox_child > 0) {
    kill(-sandbox_child, signal_number == SIGALRM ? SIGKILL : signal_number);
    if ((signal_number == SIGTERM || signal_number == SIGINT) && !cancellation_started) {
      cancellation_started = 1;
      alarm(5);
    }
  }
}

#ifndef INSPECTOR_SCRIPT
#define INSPECTOR_SCRIPT "/app/dist/src/execution/adapters/pypdf_inspect.py"
#endif

#ifndef EXTRACTOR_SCRIPT
#define EXTRACTOR_SCRIPT "/app/dist/src/execution/adapters/pdf_extract.py"
#endif

#ifndef PDF_OUTPUT_SCRIPT
#define PDF_OUTPUT_SCRIPT "/app/dist/src/execution/adapters/pdf_output.py"
#endif

#ifndef SURYA_OCR_SCRIPT
#define SURYA_OCR_SCRIPT "/app/dist/src/execution/adapters/surya_pdf.py"
#endif

#ifndef DOCLING_SCRIPT
#define DOCLING_SCRIPT "/app/dist/src/execution/adapters/docling_layout.py"
#endif

#ifndef PP_STRUCTURE_SCRIPT
#define PP_STRUCTURE_SCRIPT "/app/dist/src/execution/adapters/pp_structure_pdf.py"
#endif

#ifndef RECOVERY_SCRIPT
#define RECOVERY_SCRIPT "/app/dist/src/execution/adapters/pdf_recovery.py"
#endif

#ifndef MEDIA_NORMALIZE_SCRIPT
#define MEDIA_NORMALIZE_SCRIPT "/app/dist/src/execution/adapters/media_normalize.py"
#endif

#ifndef TRANSCRIBE_SCRIPT
#define TRANSCRIBE_SCRIPT "/app/dist/src/execution/adapters/whisper_transcribe.py"
#endif

#ifndef YTDLP_EXECUTABLE
#define YTDLP_EXECUTABLE "/usr/bin/yt-dlp"
#endif

static int set_limit(int resource, rlim_t value) {
  struct rlimit limit = {value, value};
  return setrlimit(resource, &limit);
}

static unsigned long parse_positive_limit(const char *value) {
  char *end = NULL;
  errno = 0;
  unsigned long parsed = strtoul(value, &end, 10);
  if (errno != 0 || end == value || *end != '\0' || parsed == 0) return 0;
  return parsed;
}

static int deny_network(void) {
  struct sock_filter filter[] = {
    NATIVE_SYSCALLS_ONLY,
#ifdef __NR_io_uring_setup
    DENY_SYSCALL(io_uring_setup),
#endif
    DENY_SYSCALL(socket),
    DENY_SYSCALL(socketpair),
    DENY_SYSCALL(connect),
    DENY_SYSCALL(bind),
    DENY_SYSCALL(listen),
    DENY_SYSCALL(accept),
#ifdef __NR_accept4
    DENY_SYSCALL(accept4),
#endif
    DENY_SYSCALL(sendto),
    DENY_SYSCALL(recvfrom),
    DENY_SYSCALL(sendmsg),
    DENY_SYSCALL(recvmsg),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program = {
    .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
    .filter = filter,
  };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
  return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

/* Only the Surya command needs local IPC. No Internet socket can be created,
 * including in backend descendants. Other commands retain deny_network(). */
static int deny_external_network(void) {
  struct sock_filter filter[] = {
    NATIVE_SYSCALLS_ONLY,
#ifdef __NR_io_uring_setup
    DENY_SYSCALL(io_uring_setup),
#endif
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 1, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socketpair, 0, 3),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program = { .len = sizeof(filter) / sizeof(filter[0]), .filter = filter };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
  return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--revision") == 0) {
    puts("pypdf-adapter-v1");
    return 0;
  }
  int extraction = argc == 5 && strcmp(argv[1], "extract") == 0;
  int docling = argc == 5 && strcmp(argv[1], "docling") == 0;
  int pp_structure = argc == 5 && strcmp(argv[1], "pp-structure") == 0;
  int surya_ocr = argc == 7 && strcmp(argv[1], "surya-ocr") == 0;
  int paddle_fast = argc == 7 && strcmp(argv[1], "paddle-ocr-fast") == 0;
  int paddle_ocr = argc == 7 && paddle_fast;
  int ocr_validation = argc == 6 && strcmp(argv[1], "validate-ocr") == 0;
  int recovery = argc == 10 && strcmp(argv[1], "recover") == 0;
  int recovery_assembly = argc == 5 && strcmp(argv[1], "assemble-recovered-pages") == 0;
  int normalize = (argc == 6 || argc == 8) && strcmp(argv[1], "normalize") == 0;
  int normalize_excerpt = normalize && argc == 8;
  int transcribe = argc == 7 && strcmp(argv[1], "transcribe") == 0;
  int youtube_fetch = argc == 8 && strcmp(argv[1], "fetch-youtube") == 0;
  int transcript_fetch = argc == 8 && strcmp(argv[1], "fetch-transcript") == 0;
  int media_fetch = youtube_fetch || transcript_fetch || (argc == 8 && strcmp(argv[1], "fetch") == 0);
  if (argc != 4 && !extraction && !docling && !pp_structure && !surya_ocr && !paddle_ocr && !ocr_validation && !recovery && !recovery_assembly && !normalize && !transcribe && !media_fetch) return 64;
  if (transcribe && strcmp(argv[2], "Quality") != 0) return 64;
  if ((paddle_ocr || surya_ocr) && strcmp(argv[2], "Fast") != 0 && strcmp(argv[2], "Balanced") != 0
      && strcmp(argv[2], "Quality") != 0) return 64;
  unsigned long recovery_timeout_ms = recovery ? parse_positive_limit(argv[7]) : 60000;
  unsigned long recovery_memory_bytes = recovery ? parse_positive_limit(argv[8]) : 2UL * 1024 * 1024 * 1024;
  unsigned long recovery_max_pages = recovery ? parse_positive_limit(argv[9]) : 1000;
  if (recovery && (recovery_timeout_ms == 0 || recovery_memory_bytes == 0 || recovery_max_pages == 0)) return 64;
  unsigned long media_fetch_max_bytes = media_fetch ? parse_positive_limit(argv[5]) : 1;
  unsigned long media_fetch_timeout_seconds = media_fetch ? parse_positive_limit(argv[6]) : 1;
  if (media_fetch && (media_fetch_max_bytes == 0 || media_fetch_timeout_seconds == 0)) return 64;
  pid_t worker_parent = getppid();
  if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != worker_parent) {
    perror("sandbox_unavailable");
    return 70;
  }

  sigset_t blocked_signals;
  sigset_t previous_mask;
  sigemptyset(&blocked_signals);
  sigaddset(&blocked_signals, SIGTERM);
  sigaddset(&blocked_signals, SIGINT);
  signal(SIGTERM, forward_signal);
  signal(SIGINT, forward_signal);
  signal(SIGALRM, forward_signal);
  if (sigprocmask(SIG_BLOCK, &blocked_signals, &previous_mask) != 0) {
    perror("sandbox_unavailable");
    return 70;
  }
  pid_t launcher_pid = getpid();
  pid_t child = fork();
  if (child < 0) {
    perror("sandbox_unavailable");
    return 70;
  }
  if (child == 0) {
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    if (setpgid(0, 0) != 0) _exit(70);
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) _exit(70);
    if (getppid() != launcher_pid) _exit(70);
    if (sigprocmask(SIG_SETMASK, &previous_mask, NULL) != 0) _exit(70);
    if (set_limit(RLIMIT_CPU, surya_ocr ? 3600 : recovery ? (recovery_timeout_ms + 999) / 1000 : media_fetch ? media_fetch_timeout_seconds : (normalize || docling || transcribe) ? 300 : (paddle_ocr || pp_structure) ? 180 : 60) != 0 ||
        set_limit(RLIMIT_AS, (recovery ? recovery_memory_bytes : (surya_ocr ? 8UL * 1024 : (transcribe ? 8UL * 1024 : (docling || normalize) ? 3UL * 1024 : (paddle_ocr || pp_structure) ? 5UL * 1024 : media_fetch ? 1024UL : 512UL)) * 1024 * 1024)) != 0 ||
        set_limit(RLIMIT_FSIZE, media_fetch ? media_fetch_max_bytes : ((surya_ocr || paddle_ocr || pp_structure || normalize || transcribe) ? 512UL : 64UL) * 1024 * 1024) != 0 ||
        set_limit(RLIMIT_NOFILE, 64) != 0 ||
        (!surya_ocr && !paddle_ocr && !docling && !pp_structure && !recovery && !recovery_assembly && !normalize && !transcribe && !media_fetch && set_limit(RLIMIT_NPROC, 16) != 0) ||
        (!media_fetch && (surya_ocr ? deny_external_network() : deny_network()) != 0)) {
      perror("sandbox_unavailable");
      _exit(70);
    }

    char *const child_env[] = {
      "PATH=/opt/pypdf/bin:/usr/local/bin:/usr/bin",
      "PYTHONNOUSERSITE=1",
      "PYTHONDONTWRITEBYTECODE=1",
      "PYTHONHASHSEED=0",
      "OPENBLAS_NUM_THREADS=1",
      "OMP_NUM_THREADS=1",
      "MKL_NUM_THREADS=1",
      "NUMEXPR_NUM_THREADS=1",
      "PADDLE_PDX_CACHE_HOME=/tmp/paddlex",
      "DOCLING_ARTIFACTS_PATH=/opt/docling-models",
      "HF_HUB_OFFLINE=1",
      "TRANSFORMERS_OFFLINE=1",
      "HF_HUB_DISABLE_TELEMETRY=1",
      NULL,
    };

    if (transcript_fetch) {
      char *const transcript_argv[] = {
        PYTHON_EXECUTABLE, "-s", "/app/dist/src/execution/adapters/media_transcript.py",
        argv[2], argv[3], argv[4], argv[6], NULL,
      };
      execve(transcript_argv[0], transcript_argv, child_env);
      perror("sandbox_exec_failed");
      _exit(70);
    }

    if (media_fetch) {
      char *const media_fetch_argv[] = {
        youtube_fetch ? "/usr/local/bin/matn-youtube-media" : YTDLP_EXECUTABLE,
        "--no-playlist",
        "--no-colors",
        "--no-progress",
        "--proxy", argv[4],
        "--max-filesize", argv[5],
        "--socket-timeout", argv[6],
        "--config-locations", argv[3],
        "-o", argv[2],
        "--print", "after_move:PP_FILEPATH=%(filepath)s",
        "--print", "video:PP_TITLE=%(title)s",
        "--print", "video:PP_DURATION=%(duration)s",
        "--print", "video:PP_EXTRACTOR=%(extractor)s",
        "--batch-file", "-",
        NULL,
      };
      execve(media_fetch_argv[0], media_fetch_argv, child_env);
      perror("sandbox_exec_failed");
      _exit(70);
    }

    char *const child_argv[] = {
      PYTHON_EXECUTABLE,
      surya_ocr ? SURYA_OCR_SCRIPT : transcribe ? TRANSCRIBE_SCRIPT : normalize ? MEDIA_NORMALIZE_SCRIPT : (recovery || recovery_assembly) ? RECOVERY_SCRIPT : docling ? DOCLING_SCRIPT : pp_structure ? PP_STRUCTURE_SCRIPT : paddle_ocr ? "/app/dist/src/execution/adapters/paddleocr_fast_pdf.py" : ocr_validation ? PDF_OUTPUT_SCRIPT : extraction ? EXTRACTOR_SCRIPT : INSPECTOR_SCRIPT,
      transcribe ? argv[2] : normalize ? argv[2] : recovery_assembly ? "assemble" : recovery ? argv[2] : (paddle_ocr || surya_ocr) ? "ocr" : ocr_validation ? "validate" : argv[(extraction || docling || pp_structure) ? 2 : 1],
      transcribe ? argv[3] : normalize ? argv[3] : recovery_assembly ? argv[2] : recovery ? argv[3] : (paddle_ocr || surya_ocr) ? argv[2] : ocr_validation ? argv[2] : argv[(extraction || docling || pp_structure) ? 3 : 2],
      transcribe ? argv[4] : normalize ? argv[4] : recovery_assembly ? argv[3] : recovery ? argv[4] : (paddle_ocr || surya_ocr) ? argv[3] : ocr_validation ? argv[3] : NULL,
      normalize_excerpt ? argv[6] : transcribe ? argv[5] : recovery ? argv[5] : (paddle_ocr || surya_ocr) ? argv[4] : ocr_validation ? argv[4] : NULL,
      normalize_excerpt ? argv[7] : recovery ? argv[9] : (paddle_ocr || surya_ocr) ? argv[5] : NULL,
      NULL,
    };
    execve(child_argv[0], child_argv, child_env);
    perror("sandbox_exec_failed");
    _exit(70);
  }

  if (setpgid(child, child) != 0 && errno != EACCES && errno != ESRCH) {
    kill(child, SIGKILL);
    return 70;
  }
  sandbox_child = child;
  if (sigprocmask(SIG_SETMASK, &previous_mask, NULL) != 0) {
    kill(child, SIGKILL);
    return 70;
  }

  int status;
  struct rusage usage;
  while (wait4(child, &status, 0, &usage) < 0) {
    if (errno == EINTR) continue;
    perror("sandbox_unavailable");
    return 70;
  }
  alarm(0);
  if (sandbox_child > 0) kill(-sandbox_child, SIGKILL);
  sandbox_child = -1;
  int usage_index = media_fetch ? 7 : (surya_ocr || paddle_ocr || recovery || transcribe) ? 6 : (normalize || ocr_validation) ? 5 : (recovery_assembly || extraction || docling || pp_structure) ? 4 : 3;
  FILE *usage_file = fopen(argv[usage_index], "w");
  if (usage_file == NULL) {
    perror("sandbox_unavailable");
    return 70;
  }
  double cpu_milliseconds =
    (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1000.0 +
    (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1000.0;
  fprintf(usage_file,
    "{\"cpuMilliseconds\":%.3f,\"peakMemoryBytes\":%ld}\n",
    cpu_milliseconds, usage.ru_maxrss * 1024L);
  if (fclose(usage_file) != 0) return 70;

  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 70;
}
