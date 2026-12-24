/*
 * libinclude-cache.so: preloaded into GCC's cc1 and cc1plus inside Debian, where it answers
 * "no such file" for them.
 *
 * GCC finds a header by trying to open it in every include folder. A project for an ESP32 has
 * 381 of them, so one source file is some hundred thousand calls that fail, and under proot
 * each of those stops the compiler, wakes proot, which is one process for the whole build, and
 * goes through a dozen of proot's own calls. On a Galaxy Tab S8 one such file took 10.5
 * seconds and takes 3.3 with this; the whole project went from 83 seconds to 31.
 *
 * Here each folder is listed once instead, and a name that is not in the list is refused
 * without asking the kernel. What is in the list is opened as before, so this can only save a
 * call that would have failed. It holds for the life of one compiler, in which no header comes
 * into being: a build makes those before it starts what includes them.
 *
 * The list also says what is a link, which is all that realpath() wants to know of each part of
 * a path. GCC calls that for every header it opened, 582 times in that file.
 *
 * VSCODROID_LISTED names the folders below which a list can be trusted, and without it nothing
 * changes. proot shows its own mounts in no list, and on shared storage foo.h is also Foo.h.
 *
 * Built by the NDK and loaded beside GNU's libc, so it includes the kernel's headers alone and
 * declares what it calls. scripts/test-include-cache.py compares it with the libc it stands in for.
 */
#include <linux/errno.h>
#include <linux/fcntl.h>

typedef __SIZE_TYPE__ size;
typedef unsigned int u32;

extern int *__errno_location(void);
extern void *malloc(size);
extern void free(void *);
extern void *memcpy(void *, const void *, size);
extern void *memset(void *, int, size);
extern int memcmp(const void *, const void *, size);
extern size strlen(const char *);
extern char *getenv(const char *);
extern char *getcwd(char *, size);
extern void *dlsym(void *, const char *);
extern int openat(int, const char *, int, ...);
extern int close(int);
extern int fstatfs(int, void *);
extern long getdents64(int, void *, size);
extern int prctl(int, ...);

#define NEXT ((void *)-1L)       /* RTLD_NEXT */
#define PR_GET_NAME 16
#define FUSE 0x65735546L
#define SDCARDFS 0x5dca2df5L
enum { FOLDER = 4, REGULAR = 8 };   /* DT_DIR and DT_REG */

enum state { MISSING, LISTED, UNKNOWN };
struct name { u32 hash, length, next, type; };
struct folder {
    struct folder *next;
    char *path, *text;           /* The names, one after another, each after its struct name. */
    char *real;                  /* What realpath() says of it, once that was asked. */
    u32 hash, length, used, room;
    enum state state;
    u32 heads[64];               /* Offsets in text, plus one. */
};

static struct folder *folders[1024];
static const char *trusted;
static int relative;             /* Whether the working folder is in a trusted one. */
static int active = -1;
static char *(*libc_realpath)(const char *, char *);

static u32 hash_of(const char *s, size n)
{
    u32 h = 2166136261u;
    for (size i = 0; i < n; i++) h = (h ^ (unsigned char)s[i]) * 16777619u;
    return h;
}

/* Whether no ".." in the rest of a path leads out of where it began. */
static int stays(const char *rest, size n)
{
    long depth = 0;
    for (size i = 0; i < n;) {
        size k = 0;
        while (i + k < n && rest[i + k] != '/') k++;
        if (k == 2 && rest[i] == '.' && rest[i + 1] == '.') { if (--depth < 0) return 0; }
        else if (k && !(k == 1 && rest[i] == '.')) depth++;
        i += k + 1;
    }
    return 1;
}

/* Whether `path` is one of the trusted folders, or below one. */
static int in_trusted(const char *path, size n)
{
    for (const char *t = trusted; t && *t;) {
        size k = 0;
        while (t[k] && t[k] != ':') k++;
        if (k && n >= k && !memcmp(t, path, k) && (n == k || path[k] == '/')) return stays(path + k, n - k);
        t += k;
        if (*t == ':') t++;
    }
    return 0;
}

static int add(struct folder *f, const char *s, u32 n, u32 type)
{
    u32 whole = ((u32)sizeof(struct name) + n + 3) & ~3u;
    if (f->used + whole > f->room) {
        u32 room = f->room ? f->room * 2 : 4096;
        while (room < f->used + whole) room *= 2;
        char *more = malloc(room);
        if (!more) return 0;
        if (f->text) { memcpy(more, f->text, f->used); free(f->text); }
        f->text = more;
        f->room = room;
    }
    struct name *e = (struct name *)(f->text + f->used);
    e->hash = hash_of(s, n);
    e->length = n;
    e->type = type;
    e->next = f->heads[e->hash & 63];
    memcpy(e + 1, s, n);
    f->heads[e->hash & 63] = f->used + 1;
    f->used += whole;
    return 1;
}

static void list(struct folder *f)
{
    char buffer[16384] __attribute__((aligned(8)));
    long about[32], got = -1;    /* struct statfs, which begins with its type. */
    int fd = openat(AT_FDCWD, f->path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    f->state = fd < 0 && *__errno_location() == ENOENT ? MISSING : UNKNOWN;
    if (fd < 0) return;
    if (!fstatfs(fd, about) && about[0] != FUSE && about[0] != SDCARDFS)
        while ((got = getdents64(fd, buffer, sizeof buffer)) > 0)
            for (long at = 0; at < got;) {
                /* struct linux_dirent64: inode 8, offset 8, length 2, type 1, name. */
                const char *entry = buffer + at, *s = entry + 19;
                if (!add(f, s, (u32)strlen(s), (unsigned char)entry[18])) { close(fd); return; }
                at += *(const unsigned short *)(entry + 16);
            }
    if (got == 0) f->state = LISTED;
    close(fd);
}

static enum state holds(const char *path, size n, const struct name **which, struct folder **in);

static struct folder *folder_of(const char *path, size n)
{
    u32 h = hash_of(path, n);
    struct folder **slot = &folders[h & 1023];
    for (struct folder *f = *slot; f; f = f->next)
        if (f->hash == h && f->length == n && !memcmp(f->path, path, n)) return f;
    struct folder *f = malloc(sizeof *f + n + 1);
    if (!f) return 0;
    memset(f, 0, sizeof *f);
    f->path = (char *)(f + 1);
    memcpy(f->path, path, n);
    f->path[n] = 0;
    f->hash = h;
    f->length = (u32)n;
    /* A folder that the one above does not hold need not be asked for. */
    if (holds(path, n, 0, 0) == MISSING) f->state = MISSING; else list(f);
    f->next = *slot;
    *slot = f;
    return f;
}

/*
 * MISSING when nothing is at `path`, UNKNOWN when the kernel has to say. LISTED comes with the
 * entry and its folder.
 */
static enum state holds(const char *path, size n, const struct name **which, struct folder **in)
{
    size cut = n;
    while (cut && path[cut - 1] != '/') cut--;
    const char *s = path + cut;
    u32 length = (u32)(n - cut);
    if (!length) return UNKNOWN;
    while (cut && path[cut - 1] == '/') cut--;
    if (path[0] == '/' ? !in_trusted(path, cut) : !relative || !stays(path, n)) return UNKNOWN;
    /* The working folder itself is in no list that was asked for. */
    if (n == 1 && path[0] == '.') return UNKNOWN;
    struct folder *f = cut ? folder_of(path, cut) : folder_of(".", 1);
    if (!f || f->state != LISTED) return f ? f->state : UNKNOWN;
    u32 h = hash_of(s, length);
    for (u32 at = f->heads[h & 63]; at;) {
        const struct name *e = (const struct name *)(f->text + at - 1);
        if (e->hash == h && e->length == length && !memcmp(e + 1, s, length)) {
            if (which) { *which = e; *in = f; }
            return LISTED;
        }
        at = e->next;
    }
    return MISSING;
}

static int ready(void)
{
    if (active < 0) {
        char name[16] = {0}, here[4096];
        int was = *__errno_location();
        active = 0;
        trusted = getenv("VSCODROID_LISTED");
        prctl(PR_GET_NAME, name, 0L, 0L, 0L);
        if (trusted && *trusted && !memcmp(name, "cc1", 3)) {
            relative = getcwd(here, sizeof here) && in_trusted(here, strlen(here));
            active = 1;
        }
        *__errno_location() = was;
    }
    return active;
}

int open(const char *path, int flags, ...)
{
    unsigned mode = 0;
    if ((flags & O_CREAT) || (flags & O_TMPFILE) == O_TMPFILE) {
        __builtin_va_list more;
        __builtin_va_start(more, flags);
        mode = __builtin_va_arg(more, unsigned);
        __builtin_va_end(more);
    } else if ((flags & O_ACCMODE) == O_RDONLY && ready() && holds(path, strlen(path), 0, 0) == MISSING) {
        *__errno_location() = ENOENT;
        return -1;
    }
    return openat(AT_FDCWD, path, flags, mode);
}

int open64(const char *path, int flags, ...) __attribute__((alias("open")));

/* `folder` and the name in `e`, in memory of its own. */
static char *joined(const char *folder, const struct name *e)
{
    size n = strlen(folder);
    char *all = malloc(n + e->length + 2);
    if (!all) return 0;
    memcpy(all, folder, n);
    if (n && all[n - 1] != '/') all[n++] = '/';
    memcpy(all + n, e + 1, e->length);
    all[n + e->length] = 0;
    return all;
}

static const char *real_of(struct folder *f)
{
    const struct name *e;
    struct folder *in;
    if (f->real) return f->real;
    /* "." and ".." are folders in every list, and no part of a real path. */
    if (f->path[0] == '/' && holds(f->path, f->length, &e, &in) == LISTED && e->type == FOLDER
        && *(const char *)(e + 1) != '.') {
        const char *above = real_of(in);
        if (above) f->real = joined(above, e);
    }
    if (!f->real) f->real = libc_realpath(f->path, 0);
    return f->real;
}

char *realpath(const char *path, char *to)
{
    const struct name *e;
    struct folder *in;
    if (!libc_realpath) libc_realpath = (char *(*)(const char *, char *))dlsym(NEXT, "realpath");
    if (path && ready() && holds(path, strlen(path), &e, &in) == LISTED && e->type == REGULAR) {
        const char *above = real_of(in);
        char *all = above ? joined(above, e) : 0;
        if (all && !to) return all;
        if (all && strlen(all) < 4096) { memcpy(to, all, strlen(all) + 1); free(all); return to; }
        free(all);
    }
    return libc_realpath(path, to);
}
