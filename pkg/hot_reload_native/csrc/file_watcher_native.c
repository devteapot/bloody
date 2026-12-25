#if defined(__linux__)
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <dirent.h>
#include <errno.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <unistd.h>
#elif defined(__APPLE__)
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/event.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#elif defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#if !defined(_WIN32_WINNT) || _WIN32_WINNT < 0x0600
#undef _WIN32_WINNT
#define _WIN32_WINNT 0x0600
#endif
#include <windows.h>
#include <ctype.h>
#else
#include <sys/stat.h>
#endif

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/*
 * Native OS file-watcher shim for Bloody hot_reload_native.
 * - Linux: non-blocking inotify on directories. A single-file watch monitors the parent directory and
 *   filters by the file name, so a file that is replaced by rename keeps its watch.
 * - macOS: non-blocking kqueue on directories and single files. An event on a directory only says that
 *   an entry came or went, so its children are listed and compared. Writes into a child cause no event
 *   at all, so the children are also compared every BHR_APPLE_SCAN_MS milliseconds.
 * - Windows: overlapped ReadDirectoryChangesW, which covers a whole subtree with one handle.
 * - Other platforms: stat mtime + size polling fallback.
 *
 * A path that the caller watches stays watched while it is missing. When it comes back, or when another
 * directory takes its place, it is reported and watched again.
 *
 * If the system lost events, the watched paths themselves are reported. A reported directory therefore
 * means that anything below it may have changed.
 */

#define BHR_MAX_RECURSIVE_DEPTH 64

#if defined(__APPLE__)
#define BHR_APPLE_SCAN_MS 250u

typedef struct BhrDirChild {
    char *name;
    size_t name_len;
    int64_t mtime_sec;
    int64_t mtime_nsec;
    uint64_t size;
    ino_t ino;
} BhrDirChild;
#elif defined(_WIN32)
#define BHR_WIN_BUF_SIZE 16384u
#endif

typedef struct BhrWatchEntry {
    char *path;
    size_t path_len;
    int recursive;
#if defined(__linux__) || defined(__APPLE__)
    /* The caller asked for this path. Subdirectories of a recursive watch have 0. */
    int is_user;
    /* bhr_sweep removes the entry. Until then the other entries keep their index. */
    int dead;
    /* Identify the watched directory or file. */
    dev_t dev;
    ino_t ino;
#endif
#if defined(__linux__)
    /* The watch on `dir_path`, or -1 while that directory is missing. */
    int wd;
    /* `path` itself, or the parent of a single file. */
    char *dir_path;
    int is_dir;
    char *leaf_name;
    size_t leaf_len;
#elif defined(__APPLE__)
    uint64_t watch_id;
    /* -1 while `path` is missing. */
    int fd;
    int is_dir;
    int dir_dirty;
    BhrDirChild *children;
    size_t child_len;
#elif defined(_WIN32)
    /* INVALID_HANDLE_VALUE while `dir_path` is missing. */
    HANDLE dir_handle;
    /* `path` itself, or the parent of a single file. */
    char *dir_path;
    /* The system writes here while a read is pending, so it must not move with the entry. */
    OVERLAPPED *overlapped;
    uint8_t *buf;
    DWORD vol_serial;
    DWORD file_index_high;
    DWORD file_index_low;
    int has_id;
    int is_dir;
    int armed;
    char *leaf_name;
    size_t leaf_len;
#else
    int64_t mtime_sec;
    int64_t mtime_nsec;
    uint64_t size;
    int valid;
#endif
} BhrWatchEntry;

typedef struct BhrPathItem {
    char *data;
    size_t len;
    uint64_t hash;
} BhrPathItem;

typedef struct BhrWatcher {
#if defined(__linux__)
    int inotify_fd;
    /* The kernel dropped events since the last poll. */
    int lost_events;
#elif defined(__APPLE__)
    int kq_fd;
    uint64_t next_watch_id;
    uint64_t last_scan_ms;
#endif
    BhrWatchEntry *watches;
    size_t watch_len;
    size_t watch_cap;

    BhrPathItem *pending;
    size_t pending_len;
    size_t pending_cap;
} BhrWatcher;

static void bhr_clear_pending(BhrWatcher *w) {
    if (!w) return;
    for (size_t i = 0; i < w->pending_len; ++i) {
        free(w->pending[i].data);
    }
    w->pending_len = 0;
}

static void bhr_push_pending(BhrWatcher *w, const char *path, size_t len) {
    if (!w || !path || len == 0) return;
    uint64_t hash = 14695981039346656037u; /* FNV-1a */
    for (size_t i = 0; i < len; ++i) {
        hash = (hash ^ (uint8_t)path[i]) * 1099511628211u;
    }
    for (size_t i = 0; i < w->pending_len; ++i) {
        if (w->pending[i].hash == hash && w->pending[i].len == len && memcmp(w->pending[i].data, path, len) == 0) {
            return;
        }
    }
    if (w->pending_len == w->pending_cap) {
        size_t next_cap = w->pending_cap == 0 ? 16 : w->pending_cap * 2;
        BhrPathItem *grown = (BhrPathItem *)realloc(w->pending, next_cap * sizeof(BhrPathItem));
        if (!grown) return;
        w->pending = grown;
        w->pending_cap = next_cap;
    }
    char *copy = (char *)malloc(len + 1);
    if (!copy) return;
    memcpy(copy, path, len);
    copy[len] = '\0';
    w->pending[w->pending_len].data = copy;
    w->pending[w->pending_len].len = len;
    w->pending[w->pending_len].hash = hash;
    w->pending_len += 1;
}

static int bhr_ensure_watch_cap(BhrWatcher *w) {
    if (w->watch_len < w->watch_cap) return 1;
    size_t next_cap = w->watch_cap == 0 ? 16 : w->watch_cap * 2;
    BhrWatchEntry *grown = (BhrWatchEntry *)realloc(w->watches, next_cap * sizeof(BhrWatchEntry));
    if (!grown) return 0;
    w->watches = grown;
    w->watch_cap = next_cap;
    return 1;
}

static int bhr_is_descendant_path(const char *parent, size_t parent_len, const char *child, size_t child_len) {
    if (child_len <= parent_len) return 0;
    if (memcmp(parent, child, parent_len) != 0) return 0;
    if (parent_len > 0 && (parent[parent_len - 1] == '/' || parent[parent_len - 1] == '\\')) {
        return 1;
    }
    return child[parent_len] == '/' || child[parent_len] == '\\';
}

#if defined(__linux__) || defined(__APPLE__)
static char *bhr_join_path(const char *dir, size_t dir_len, const char *name, size_t name_len, size_t *out_len) {
    int has_slash = (dir_len > 0 && dir[dir_len - 1] == '/');
    size_t full_len = dir_len + (has_slash ? 0u : 1u) + name_len;
    char *full = (char *)malloc(full_len + 1u);
    if (!full) return NULL;
    memcpy(full, dir, dir_len);
    size_t pos = dir_len;
    if (!has_slash) full[pos++] = '/';
    memcpy(full + pos, name, name_len);
    full[full_len] = '\0';
    if (out_len) *out_len = full_len;
    return full;
}

static void bhr_remove_watch_at(BhrWatcher *w, size_t idx);

/* Marks the watches below `path` as dead, and with `self` also the one on `path`. Watches of the caller stay. */
static void bhr_forget_dir(BhrWatcher *w, const char *path, size_t len, int self) {
    for (size_t i = 0; i < w->watch_len; ++i) {
        BhrWatchEntry *entry = &w->watches[i];
        if (entry->is_user) continue;
        if (bhr_is_descendant_path(path, len, entry->path, entry->path_len) ||
            (self && entry->path_len == len && memcmp(entry->path, path, len) == 0)) {
            entry->dead = 1;
        }
    }
}

static void bhr_sweep(BhrWatcher *w) {
    size_t i = 0;
    while (i < w->watch_len) {
        if (w->watches[i].dead) {
            bhr_remove_watch_at(w, i);
        } else {
            ++i;
        }
    }
}
#endif

static uint32_t bhr_watch_internal(BhrWatcher *w, const char *path, size_t len, int recursive, int is_user);

#if defined(__linux__)
/* Returns 0 if a subdirectory exists but cannot be watched. Without `recursive` it only reports the entries. */
static int bhr_linux_watch_subdirs(BhrWatcher *w, const char *dir_path, size_t dir_len, int recursive, int emit_initial, int depth) {
    DIR *dir = opendir(dir_path);
    if (!dir) return errno == ENOENT;

    int ok = 1;
    struct dirent *de;
    while ((de = readdir(dir)) != NULL) {
        const char *name = de->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
        }
        size_t name_len = strlen(name);
        size_t full_len = 0;
        char *full = bhr_join_path(dir_path, dir_len, name, name_len, &full_len);
        if (!full) {
            ok = 0;
            continue;
        }
        struct stat st;
        if (lstat(full, &st) == 0) {
            // Files can arrive before the first inotify watch on a new directory.
            if (emit_initial) bhr_push_pending(w, full, full_len);
            if (recursive && S_ISDIR(st.st_mode)) {
                if (depth >= BHR_MAX_RECURSIVE_DEPTH) {
                    ok = 0;
                } else if (bhr_watch_internal(w, full, full_len, 1, 0)) {
                    ok = bhr_linux_watch_subdirs(w, full, full_len, 1, emit_initial, depth + 1) && ok;
                } else if (lstat(full, &st) == 0) {
                    ok = 0;
                }
            }
        }
        free(full);
    }
    closedir(dir);
    return ok;
}

/* Watches the directory that `entry->dir_path` names now. */
static int bhr_linux_attach(BhrWatcher *w, BhrWatchEntry *entry) {
    uint32_t mask = IN_CLOSE_WRITE | IN_MODIFY | IN_MOVED_TO | IN_MOVED_FROM | IN_CREATE | IN_DELETE | IN_ATTRIB | IN_ONLYDIR;
    struct stat st;
    entry->wd = -1;
    if (stat(entry->dir_path, &st) != 0) return 0;
    entry->dev = st.st_dev;
    entry->ino = st.st_ino;
    entry->wd = inotify_add_watch(w->inotify_fd, entry->dir_path, mask);
    return entry->wd >= 0;
}

/* Stops the watch `wd` unless an entry still uses it. */
static void bhr_linux_release(BhrWatcher *w, int wd) {
    if (wd < 0) return;
    for (size_t i = 0; i < w->watch_len; ++i) {
        if (w->watches[i].wd == wd) return;
    }
    inotify_rm_watch(w->inotify_fd, wd);
}

static void bhr_linux_free_entry(BhrWatcher *w, size_t idx) {
    int wd = w->watches[idx].wd;
    w->watches[idx].wd = -1;
    bhr_linux_release(w, wd);
    free(w->watches[idx].dir_path);
    free(w->watches[idx].leaf_name);
    free(w->watches[idx].path);
}

/* Watches the caller's paths again if their directory was replaced or came back, or if events were lost. */
static void bhr_linux_check_user(BhrWatcher *w) {
    size_t count = w->watch_len;
    for (size_t i = 0; i < count; ++i) {
        BhrWatchEntry *entry = &w->watches[i];
        if (!entry->is_user) continue;
        struct stat st;
        int is_there = stat(entry->dir_path, &st) == 0 && S_ISDIR(st.st_mode);
        int is_same = is_there
            ? (entry->wd >= 0 && entry->dev == st.st_dev && entry->ino == st.st_ino)
            : entry->wd < 0;
        if (is_same && !w->lost_events) continue;

        int old_wd = entry->wd;
        if (entry->is_dir) bhr_forget_dir(w, entry->path, entry->path_len, 0);
        int is_watched = bhr_linux_attach(w, entry);
        if (entry->wd != old_wd) bhr_linux_release(w, old_wd);
        if (old_wd < 0 && !is_watched) continue; /* It was reported when it went missing. */
        bhr_push_pending(w, entry->path, entry->path_len);
        if (is_watched && entry->is_dir) {
            /* This can move the entries, but not their path strings. */
            bhr_linux_watch_subdirs(w, entry->path, entry->path_len, entry->recursive, 1, 0);
        }
    }
    w->lost_events = 0;
    bhr_sweep(w);
}
#elif defined(__APPLE__)
static void bhr_apple_free_children(BhrDirChild *children, size_t len) {
    if (!children) return;
    for (size_t i = 0; i < len; ++i) {
        free(children[i].name);
    }
    free(children);
}

static const BhrDirChild *bhr_apple_find_child(const BhrDirChild *list, size_t list_len, const char *name, size_t name_len) {
    for (size_t i = 0; i < list_len; ++i) {
        if (list[i].name_len == name_len &&
            memcmp(list[i].name, name, name_len) == 0) {
            return &list[i];
        }
    }
    return NULL;
}

static size_t bhr_apple_find_by_id(const BhrWatcher *w, uint64_t watch_id) {
    for (size_t i = 0; i < w->watch_len; ++i) {
        if (!w->watches[i].dead && w->watches[i].watch_id == watch_id) {
            return i;
        }
    }
    return SIZE_MAX;
}

static void bhr_apple_free_entry(BhrWatcher *w, size_t idx) {
    bhr_apple_free_children(w->watches[idx].children, w->watches[idx].child_len);
    if (w->watches[idx].fd >= 0) {
        close(w->watches[idx].fd);
    }
    free(w->watches[idx].path);
}

static void bhr_apple_scan_dir_by_id(BhrWatcher *w, uint64_t watch_id, int emit_changes, int depth);

static void bhr_apple_push_user_root(BhrWatcher *w, const char *path, size_t len) {
    int pushed = 0;
    for (size_t i = 0; i < w->watch_len; ++i) {
        const BhrWatchEntry *entry = &w->watches[i];
        if (entry->dead || !entry->is_user) continue;
        if ((entry->path_len == len && memcmp(entry->path, path, len) == 0) ||
            bhr_is_descendant_path(entry->path, entry->path_len, path, len)) {
            bhr_push_pending(w, entry->path, entry->path_len);
            pushed = 1;
        }
    }
    if (!pushed) {
        bhr_push_pending(w, path, len);
    }
}

/* Returns 0 if a subdirectory exists but cannot be watched. Without `recursive` it only reports the entries. */
static int bhr_apple_watch_subdirs(BhrWatcher *w, const char *dir_path, size_t dir_len, int recursive, int emit_initial, int depth) {
    DIR *dir = opendir(dir_path);
    if (!dir) return errno == ENOENT;

    int ok = 1;
    struct dirent *de;
    while ((de = readdir(dir)) != NULL) {
        const char *name = de->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
        }
        size_t name_len = strlen(name);
        size_t full_len = 0;
        char *full = bhr_join_path(dir_path, dir_len, name, name_len, &full_len);
        if (!full) {
            ok = 0;
            continue;
        }
        struct stat st;
        if (lstat(full, &st) == 0) {
            if (emit_initial) bhr_push_pending(w, full, full_len);
            if (recursive && S_ISDIR(st.st_mode)) {
                if (depth >= BHR_MAX_RECURSIVE_DEPTH) {
                    ok = 0;
                } else if (bhr_watch_internal(w, full, full_len, 1, 0)) {
                    ok = bhr_apple_watch_subdirs(w, full, full_len, 1, emit_initial, depth + 1) && ok;
                } else if (lstat(full, &st) == 0) {
                    ok = 0;
                }
            }
        }
        free(full);
    }
    closedir(dir);
    return ok;
}

/* Opens what `entry->path` names now and registers it with the kqueue. */
static int bhr_apple_attach(BhrWatcher *w, BhrWatchEntry *entry) {
    entry->fd = open(entry->path, O_EVTONLY | O_CLOEXEC);
    if (entry->fd < 0) return 0;
    struct stat st;
    struct kevent kev;
    EV_SET(
        &kev,
        (uintptr_t)entry->fd,
        EVFILT_VNODE,
        EV_ADD | EV_CLEAR,
        NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_RENAME | NOTE_DELETE,
        0,
        (void *)(uintptr_t)entry->watch_id
    );
    if (fstat(entry->fd, &st) != 0 || kevent(w->kq_fd, &kev, 1, NULL, 0, NULL) < 0) {
        close(entry->fd);
        entry->fd = -1;
        return 0;
    }
    entry->is_dir = S_ISDIR(st.st_mode) ? 1 : 0;
    entry->dev = st.st_dev;
    entry->ino = st.st_ino;
    return 1;
}

/* Watches the caller's paths again if something else is there now. */
static void bhr_apple_check_user(BhrWatcher *w) {
    size_t count = w->watch_len;
    for (size_t i = 0; i < count; ++i) {
        BhrWatchEntry *entry = &w->watches[i];
        if (!entry->is_user) continue;
        struct stat st;
        int is_there = stat(entry->path, &st) == 0;
        int is_same = is_there
            ? (entry->fd >= 0 && entry->dev == st.st_dev && entry->ino == st.st_ino)
            : entry->fd < 0;
        if (is_same) continue;

        int was_missing = entry->fd < 0;
        if (!was_missing) close(entry->fd);
        if (entry->is_dir) bhr_forget_dir(w, entry->path, entry->path_len, 0);
        bhr_apple_free_children(entry->children, entry->child_len);
        entry->children = NULL;
        entry->child_len = 0;
        int is_watched = bhr_apple_attach(w, entry);
        if (was_missing && !is_watched) continue; /* It was reported when it went missing. */
        bhr_push_pending(w, entry->path, entry->path_len);
        if (is_watched && entry->is_dir) {
            char *entry_path = entry->path;
            size_t entry_path_len = entry->path_len;
            int entry_recursive = entry->recursive;
            bhr_apple_scan_dir_by_id(w, entry->watch_id, 0, 0);
            /* This can move the entries, but not their path strings. */
            if (!bhr_apple_watch_subdirs(w, entry_path, entry_path_len, entry_recursive, 1, 0)) {
                bhr_push_pending(w, entry_path, entry_path_len);
            }
        }
    }
    bhr_sweep(w);
}

static void bhr_apple_scan_dir_by_id(BhrWatcher *w, uint64_t watch_id, int emit_changes, int depth) {
    size_t idx = bhr_apple_find_by_id(w, watch_id);
    if (idx == SIZE_MAX) return;
    BhrWatchEntry *entry = &w->watches[idx];

    DIR *dir = opendir(entry->path);
    if (!dir) {
        int saved_errno = errno;
        if (emit_changes) {
            for (size_t i = 0; i < entry->child_len; ++i) {
                size_t full_len = 0;
                char *full = bhr_join_path(entry->path, entry->path_len, entry->children[i].name, entry->children[i].name_len, &full_len);
                if (full) {
                    bhr_push_pending(w, full, full_len);
                    free(full);
                }
            }
            if (saved_errno != ENOENT) {
                bhr_apple_push_user_root(w, entry->path, entry->path_len);
            }
        }
        bhr_apple_free_children(entry->children, entry->child_len);
        entry->children = NULL;
        entry->child_len = 0;
        return;
    }

    BhrDirChild *next = NULL;
    size_t next_len = 0;
    size_t next_cap = 0;

    char **new_subdirs = NULL;
    size_t *new_subdir_lens = NULL;
    size_t new_subdir_len = 0;
    size_t new_subdir_cap = 0;
    int subdir_failed = 0;

    struct dirent *de;
    while ((de = readdir(dir)) != NULL) {
        const char *name = de->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
        }
        size_t name_len = strlen(name);
        size_t full_len = 0;
        char *full = bhr_join_path(entry->path, entry->path_len, name, name_len, &full_len);
        if (!full) {
            if (emit_changes) subdir_failed = 1;
            continue;
        }

        struct stat st;
        int64_t mt_sec = 0;
        int64_t mt_nsec = 0;
        uint64_t sz = 0;
        ino_t ino = 0;
        int child_is_dir = 0;
        if (lstat(full, &st) == 0) {
            mt_sec = (int64_t)st.st_mtimespec.tv_sec;
            mt_nsec = (int64_t)st.st_mtimespec.tv_nsec;
            sz = (uint64_t)st.st_size;
            ino = st.st_ino;
            child_is_dir = S_ISDIR(st.st_mode) ? 1 : 0;
        }

        if (emit_changes) {
            const BhrDirChild *prev = bhr_apple_find_child(entry->children, entry->child_len, name, name_len);
            int is_new = !prev || prev->ino != ino;
            /* The mtime of a subdirectory changes with its entries, which have their own watch. */
            int is_changed = !(child_is_dir && entry->recursive) &&
                (!prev || prev->mtime_sec != mt_sec || prev->mtime_nsec != mt_nsec || prev->size != sz);
            if (is_new || is_changed) {
                bhr_push_pending(w, full, full_len);
            }
            if (is_new) bhr_forget_dir(w, full, full_len, 1);
            if (is_new && child_is_dir && entry->recursive) {
                if (depth >= BHR_MAX_RECURSIVE_DEPTH) {
                    subdir_failed = 1;
                } else {
                    if (new_subdir_len == new_subdir_cap) {
                        size_t ncap = new_subdir_cap == 0 ? 4u : new_subdir_cap * 2u;
                        char **gp = (char **)realloc(new_subdirs, ncap * sizeof(char *));
                        size_t *gl = (size_t *)realloc(new_subdir_lens, ncap * sizeof(size_t));
                        if (gp && gl) {
                            new_subdirs = gp;
                            new_subdir_lens = gl;
                            new_subdir_cap = ncap;
                        } else {
                            if (gp) new_subdirs = gp;
                            if (gl) new_subdir_lens = gl;
                            subdir_failed = 1;
                        }
                    }
                    if (new_subdir_len < new_subdir_cap) {
                        new_subdirs[new_subdir_len] = full;
                        new_subdir_lens[new_subdir_len] = full_len;
                        new_subdir_len += 1u;
                        full = NULL; /* ownership transferred */
                    }
                }
            }
        }
        free(full);

        if (next_len == next_cap) {
            size_t grown_cap = next_cap == 0 ? 16u : next_cap * 2u;
            BhrDirChild *grown = (BhrDirChild *)realloc(next, grown_cap * sizeof(BhrDirChild));
            if (!grown) continue;
            next = grown;
            next_cap = grown_cap;
        }
        char *name_copy = (char *)malloc(name_len + 1u);
        if (!name_copy) continue;
        memcpy(name_copy, name, name_len + 1u);
        next[next_len].name = name_copy;
        next[next_len].name_len = name_len;
        next[next_len].mtime_sec = mt_sec;
        next[next_len].mtime_nsec = mt_nsec;
        next[next_len].size = sz;
        next[next_len].ino = ino;
        next_len += 1u;
    }
    closedir(dir);

    /* Emit deletion events for any previously seen children that disappeared */
    if (emit_changes) {
        for (size_t i = 0; i < entry->child_len; ++i) {
            if (!bhr_apple_find_child(next, next_len, entry->children[i].name, entry->children[i].name_len)) {
                size_t full_len = 0;
                char *full = bhr_join_path(entry->path, entry->path_len, entry->children[i].name, entry->children[i].name_len, &full_len);
                if (full) {
                    bhr_push_pending(w, full, full_len);
                    bhr_forget_dir(w, full, full_len, 1);
                    free(full);
                }
            }
        }
        if (subdir_failed) {
            bhr_apple_push_user_root(w, entry->path, entry->path_len);
        }
    }

    bhr_apple_free_children(entry->children, entry->child_len);
    entry->children = next;
    entry->child_len = next_len;

    /* Watch newly created subdirectories after releasing pointer into w->watches */
    for (size_t i = 0; i < new_subdir_len; ++i) {
        int attached = 0;
        if (bhr_watch_internal(w, new_subdirs[i], new_subdir_lens[i], 1, 0)) {
            attached = bhr_apple_watch_subdirs(w, new_subdirs[i], new_subdir_lens[i], 1, 1, depth + 1);
        } else {
            struct stat st;
            attached = (lstat(new_subdirs[i], &st) != 0 && errno == ENOENT);
        }
        if (!attached) {
            bhr_apple_push_user_root(w, new_subdirs[i], new_subdir_lens[i]);
        }
        free(new_subdirs[i]);
    }
    free(new_subdirs);
    free(new_subdir_lens);
}
#elif defined(_WIN32)
static WCHAR *bhr_win_utf8_to_wide(const char *utf8) {
    if (!utf8) return NULL;
    int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, NULL, 0);
    if (needed <= 0) return NULL;
    WCHAR *wide = (WCHAR *)malloc((size_t)needed * sizeof(WCHAR));
    if (!wide) return NULL;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, wide, needed) != needed) {
        free(wide);
        return NULL;
    }
    return wide;
}

static DWORD bhr_win_get_attrs(const char *path) {
    WCHAR *wpath = bhr_win_utf8_to_wide(path);
    if (!wpath) return INVALID_FILE_ATTRIBUTES;
    DWORD attrs = GetFileAttributesW(wpath);
    free(wpath);
    return attrs;
}

static int bhr_win_arm(BhrWatchEntry *entry) {
    if (entry->dir_handle == INVALID_HANDLE_VALUE) return 0;
    ResetEvent(entry->overlapped->hEvent);
    DWORD filter = FILE_NOTIFY_CHANGE_FILE_NAME
        | FILE_NOTIFY_CHANGE_DIR_NAME
        | FILE_NOTIFY_CHANGE_SIZE
        | FILE_NOTIFY_CHANGE_LAST_WRITE
        | FILE_NOTIFY_CHANGE_CREATION;
    BOOL ok = ReadDirectoryChangesW(
        entry->dir_handle,
        entry->buf,
        BHR_WIN_BUF_SIZE,
        entry->recursive ? TRUE : FALSE,
        filter,
        NULL,
        entry->overlapped,
        NULL
    );
    entry->armed = ok ? 1 : 0;
    return entry->armed;
}

static void bhr_win_close(BhrWatchEntry *entry) {
    if (entry->dir_handle == INVALID_HANDLE_VALUE) return;
    if (entry->armed) {
        /* The system may write to `overlapped` and `buf` until the cancelled read has ended. */
        DWORD ignored = 0;
        if (CancelIoEx(entry->dir_handle, entry->overlapped) || GetLastError() != ERROR_NOT_FOUND) {
            GetOverlappedResult(entry->dir_handle, entry->overlapped, &ignored, TRUE);
        }
        entry->armed = 0;
    }
    CloseHandle(entry->dir_handle);
    entry->dir_handle = INVALID_HANDLE_VALUE;
    entry->has_id = 0;
}

/* Opens the directory that `entry->dir_path` names now and starts to read its changes. */
static int bhr_win_open(BhrWatchEntry *entry) {
    WCHAR *wdir = bhr_win_utf8_to_wide(entry->dir_path);
    if (!wdir) return 0;
    entry->dir_handle = CreateFileW(
        wdir,
        FILE_LIST_DIRECTORY,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
        NULL
    );
    free(wdir);
    if (entry->dir_handle == INVALID_HANDLE_VALUE) return 0;
    BY_HANDLE_FILE_INFORMATION info;
    if (GetFileInformationByHandle(entry->dir_handle, &info)) {
        entry->vol_serial = info.dwVolumeSerialNumber;
        entry->file_index_high = info.nFileIndexHigh;
        entry->file_index_low = info.nFileIndexLow;
        entry->has_id = 1;
    } else {
        entry->has_id = 0;
    }
    if (bhr_win_arm(entry)) return 1;
    bhr_win_close(entry);
    return 0;
}

/* Returns 1 if `entry->dir_path` still names the same directory as `entry->dir_handle`. */
static int bhr_win_dir_matches(const BhrWatchEntry *entry) {
    if (entry->dir_handle == INVALID_HANDLE_VALUE) return 0;
    WCHAR *wdir = bhr_win_utf8_to_wide(entry->dir_path);
    if (!wdir) return 0;
    HANDLE probe = CreateFileW(
        wdir,
        0,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        NULL
    );
    free(wdir);
    if (probe == INVALID_HANDLE_VALUE) return 0;
    BY_HANDLE_FILE_INFORMATION info;
    BOOL ok = GetFileInformationByHandle(probe, &info);
    CloseHandle(probe);
    if (!ok) {
        return entry->has_id ? 0 : 1;
    }
    if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) return 0;
    if (!entry->has_id) return 1;
    return info.dwVolumeSerialNumber == entry->vol_serial
        && info.nFileIndexHigh == entry->file_index_high
        && info.nFileIndexLow == entry->file_index_low;
}

static int bhr_win_ieq(const char *a, size_t alen, const char *b, size_t blen) {
    if (alen != blen) return 0;
    for (size_t i = 0; i < alen; ++i) {
        if (tolower((unsigned char)a[i]) != tolower((unsigned char)b[i])) return 0;
    }
    return 1;
}

static void bhr_win_free_entry(BhrWatcher *w, size_t idx) {
    BhrWatchEntry *entry = &w->watches[idx];
    bhr_win_close(entry);
    CloseHandle(entry->overlapped->hEvent);
    free(entry->overlapped);
    free(entry->dir_path);
    free(entry->buf);
    free(entry->leaf_name);
    free(entry->path);
}
#endif

static void bhr_remove_watch_at(BhrWatcher *w, size_t idx) {
    if (idx >= w->watch_len) return;
#if defined(__linux__)
    bhr_linux_free_entry(w, idx);
#elif defined(__APPLE__)
    bhr_apple_free_entry(w, idx);
#elif defined(_WIN32)
    bhr_win_free_entry(w, idx);
#else
    free(w->watches[idx].path);
#endif
    if (idx + 1u < w->watch_len) {
        memmove(&w->watches[idx], &w->watches[idx + 1u], (w->watch_len - idx - 1u) * sizeof(BhrWatchEntry));
    }
    w->watch_len -= 1u;
}

uint64_t bhr_watcher_new(void) {
    BhrWatcher *w = (BhrWatcher *)calloc(1, sizeof(BhrWatcher));
    if (!w) return 0;
#if defined(__linux__)
    w->inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (w->inotify_fd < 0) {
        free(w);
        return 0;
    }
#elif defined(__APPLE__)
    w->kq_fd = kqueue();
    if (w->kq_fd < 0) {
        free(w);
        return 0;
    }
    w->next_watch_id = 1;
#endif
    return (uint64_t)(uintptr_t)w;
}

void bhr_watcher_destroy(uint64_t handle) {
    if (handle == 0) return;
    BhrWatcher *w = (BhrWatcher *)(uintptr_t)handle;
    bhr_clear_pending(w);
    free(w->pending);
    while (w->watch_len > 0) {
        bhr_remove_watch_at(w, w->watch_len - 1u);
    }
    free(w->watches);
#if defined(__linux__)
    if (w->inotify_fd >= 0) {
        close(w->inotify_fd);
    }
#elif defined(__APPLE__)
    if (w->kq_fd >= 0) {
        close(w->kq_fd);
    }
#endif
    free(w);
}

static uint32_t bhr_watch_internal(BhrWatcher *w, const char *path, size_t len, int recursive, int is_user) {
    (void)is_user;
    if (!w || !path || len == 0) return 0;

    for (size_t i = 0; i < w->watch_len; ++i) {
#if defined(__linux__) || defined(__APPLE__)
        if (w->watches[i].dead) continue;
#endif
        if (w->watches[i].path_len == len && memcmp(w->watches[i].path, path, len) == 0) {
            if (recursive) {
                w->watches[i].recursive = 1;
            }
#if defined(__linux__) || defined(__APPLE__)
            w->watches[i].is_user |= is_user;
#endif
            return 1;
        }
    }

    char *cpath = (char *)malloc(len + 1);
    if (!cpath) return 0;
    memcpy(cpath, path, len);
    cpath[len] = '\0';

    if (!bhr_ensure_watch_cap(w)) {
        free(cpath);
        return 0;
    }

#if defined(__linux__)
    struct stat st;
    if (stat(cpath, &st) != 0) {
        free(cpath);
        return 0;
    }
    int is_dir = S_ISDIR(st.st_mode) ? 1 : 0;
    const char *last_slash = strrchr(cpath, '/');
    const char *leaf = last_slash ? last_slash + 1 : cpath;
    const char *dir = cpath;
    size_t dir_len = len;
    if (!is_dir) {
        dir = last_slash ? cpath : ".";
        dir_len = last_slash && last_slash != cpath ? (size_t)(last_slash - cpath) : 1u;
    }
    BhrWatchEntry fresh;
    memset(&fresh, 0, sizeof(fresh));
    fresh.path = cpath;
    fresh.path_len = len;
    fresh.recursive = (is_dir && recursive) ? 1 : 0;
    fresh.is_user = is_user;
    fresh.is_dir = is_dir;
    fresh.dir_path = (char *)malloc(dir_len + 1u);
    fresh.leaf_len = is_dir ? 0 : strlen(leaf);
    fresh.leaf_name = (char *)malloc(fresh.leaf_len + 1u);
    if (!fresh.dir_path || !fresh.leaf_name) {
        free(fresh.dir_path);
        free(fresh.leaf_name);
        free(cpath);
        return 0;
    }
    memcpy(fresh.dir_path, dir, dir_len);
    fresh.dir_path[dir_len] = '\0';
    memcpy(fresh.leaf_name, leaf, fresh.leaf_len);
    fresh.leaf_name[fresh.leaf_len] = '\0';
    if (!bhr_linux_attach(w, &fresh)) {
        free(fresh.dir_path);
        free(fresh.leaf_name);
        free(cpath);
        return 0;
    }
    w->watches[w->watch_len++] = fresh;
    return 1;
#elif defined(__APPLE__)
    BhrWatchEntry fresh;
    memset(&fresh, 0, sizeof(fresh));
    fresh.path = cpath;
    fresh.path_len = len;
    fresh.is_user = is_user;
    fresh.watch_id = w->next_watch_id++;
    if (!bhr_apple_attach(w, &fresh)) {
        free(cpath);
        return 0;
    }
    fresh.recursive = (fresh.is_dir && recursive) ? 1 : 0;
    w->watches[w->watch_len++] = fresh;
    if (fresh.is_dir) {
        bhr_apple_scan_dir_by_id(w, fresh.watch_id, 0, 0);
    }
    return 1;
#elif defined(_WIN32)
    DWORD attrs = bhr_win_get_attrs(cpath);
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        free(cpath);
        return 0;
    }
    int is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 ? 1 : 0;
    char *watch_dir = NULL;
    char *leaf_copy = NULL;
    size_t leaf_len = 0;

    if (is_dir) {
        watch_dir = (char *)malloc(len + 1);
        if (!watch_dir) {
            free(cpath);
            return 0;
        }
        memcpy(watch_dir, cpath, len + 1);
    } else {
        const char *last_fwd = strrchr(cpath, '/');
        const char *last_bck = strrchr(cpath, '\\');
        const char *last_sep = (last_fwd && last_bck) ? (last_fwd > last_bck ? last_fwd : last_bck)
            : (last_fwd ? last_fwd : last_bck);
        const char *leaf = cpath;
        if (last_sep) {
            leaf = last_sep + 1;
            size_t dir_len = (size_t)(last_sep - cpath);
            if (dir_len == 0) {
                watch_dir = (char *)malloc(2);
                if (watch_dir) { watch_dir[0] = '\\'; watch_dir[1] = '\0'; }
            } else {
                watch_dir = (char *)malloc(dir_len + 1);
                if (watch_dir) { memcpy(watch_dir, cpath, dir_len); watch_dir[dir_len] = '\0'; }
            }
        } else {
            watch_dir = (char *)malloc(2);
            if (watch_dir) { watch_dir[0] = '.'; watch_dir[1] = '\0'; }
        }
        leaf_len = strlen(leaf);
        leaf_copy = (char *)malloc(leaf_len + 1);
        if (!watch_dir || !leaf_copy || leaf_len == 0) {
            free(watch_dir);
            free(leaf_copy);
            free(cpath);
            return 0;
        }
        memcpy(leaf_copy, leaf, leaf_len + 1);
    }

    BhrWatchEntry fresh;
    memset(&fresh, 0, sizeof(fresh));
    fresh.path = cpath;
    fresh.path_len = len;
    fresh.recursive = (is_dir && recursive) ? 1 : 0;
    fresh.dir_handle = INVALID_HANDLE_VALUE;
    fresh.dir_path = watch_dir;
    fresh.is_dir = is_dir;
    fresh.leaf_name = leaf_copy;
    fresh.leaf_len = leaf_len;
    fresh.buf = (uint8_t *)malloc(BHR_WIN_BUF_SIZE);
    fresh.overlapped = (OVERLAPPED *)calloc(1, sizeof(OVERLAPPED));
    HANDLE ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (fresh.overlapped) fresh.overlapped->hEvent = ev;
    if (!ev || !fresh.buf || !fresh.overlapped || !bhr_win_open(&fresh)) {
        if (ev) CloseHandle(ev);
        free(fresh.overlapped);
        free(fresh.buf);
        free(leaf_copy);
        free(watch_dir);
        free(cpath);
        return 0;
    }
    w->watches[w->watch_len++] = fresh;
    return 1;
#else
    struct stat st;
    if (stat(cpath, &st) != 0) {
        free(cpath);
        return 0;
    }
    BhrWatchEntry *entry = &w->watches[w->watch_len++];
    entry->path = cpath;
    entry->path_len = len;
    entry->recursive = recursive ? 1 : 0;
    entry->mtime_sec = (int64_t)st.st_mtime;
    entry->mtime_nsec = 0;
    entry->size = (uint64_t)st.st_size;
    entry->valid = 1;
    return 1;
#endif
}

uint32_t bhr_watcher_watch(uint64_t handle, const uint8_t *path, size_t len) {
    if (handle == 0 || !path || len == 0) return 0;
    BhrWatcher *w = (BhrWatcher *)(uintptr_t)handle;
    return bhr_watch_internal(w, (const char *)path, len, 0, 1);
}

uint32_t bhr_watcher_unwatch(uint64_t handle, const uint8_t *path, size_t len);

uint32_t bhr_watcher_watch_recursive(uint64_t handle, const uint8_t *path, size_t len) {
    if (handle == 0 || !path || len == 0) return 0;
    BhrWatcher *w = (BhrWatcher *)(uintptr_t)handle;
#if defined(__linux__) || defined(__APPLE__)
    char *cpath = (char *)malloc(len + 1u);
    if (!cpath) return 0;
    memcpy(cpath, path, len);
    cpath[len] = '\0';

    size_t prev_watch_len = w->watch_len;
    uint8_t *prev_flags = NULL;
    if (prev_watch_len > 0u) {
        prev_flags = (uint8_t *)malloc(prev_watch_len);
        if (!prev_flags) {
            free(cpath);
            return 0;
        }
        for (size_t i = 0; i < prev_watch_len; ++i) {
            prev_flags[i] = (uint8_t)((w->watches[i].recursive ? 1u : 0u) | (w->watches[i].is_user ? 2u : 0u));
        }
    }

    if (!bhr_watch_internal(w, cpath, len, 1, 1)) {
        free(prev_flags);
        free(cpath);
        return 0;
    }

    struct stat st;
    int subdirs_ok = 1;
    if (stat(cpath, &st) == 0 && S_ISDIR(st.st_mode)) {
#if defined(__linux__)
        subdirs_ok = bhr_linux_watch_subdirs(w, cpath, len, 1, 0, 0);
#else
        subdirs_ok = bhr_apple_watch_subdirs(w, cpath, len, 1, 0, 0);
#endif
    }
    if (!subdirs_ok) {
        while (w->watch_len > prev_watch_len) {
            bhr_remove_watch_at(w, w->watch_len - 1u);
        }
        for (size_t i = 0; i < prev_watch_len; ++i) {
            w->watches[i].recursive = (prev_flags[i] & 1u) ? 1 : 0;
            w->watches[i].is_user = (prev_flags[i] & 2u) ? 1 : 0;
        }
        free(prev_flags);
        free(cpath);
        return 0;
    }
    free(prev_flags);
    free(cpath);
    return 1;
#else
    return bhr_watch_internal(w, (const char *)path, len, 1, 1);
#endif
}

uint32_t bhr_watcher_unwatch(uint64_t handle, const uint8_t *path, size_t len) {
    if (handle == 0 || !path || len == 0) return 0;
    BhrWatcher *w = (BhrWatcher *)(uintptr_t)handle;

    int found = 0;
    int was_recursive = 0;
    for (size_t i = 0; i < w->watch_len; ++i) {
        if (w->watches[i].path_len == len && memcmp(w->watches[i].path, path, len) == 0) {
            was_recursive = w->watches[i].recursive;
            bhr_remove_watch_at(w, i);
            found = 1;
            break;
        }
    }
    if (!found) return 0;

    if (was_recursive) {
        size_t i = 0;
        while (i < w->watch_len) {
            if (
#if defined(__linux__) || defined(__APPLE__)
                !w->watches[i].is_user &&
#endif
                bhr_is_descendant_path((const char *)path, len, w->watches[i].path, w->watches[i].path_len)) {
                bhr_remove_watch_at(w, i);
            } else {
                ++i;
            }
        }
    }
    return 1;
}

uint32_t bhr_watcher_poll(uint64_t handle) {
    if (handle == 0) return 0;
    BhrWatcher *w = (BhrWatcher *)(uintptr_t)handle;
    bhr_clear_pending(w);

#if defined(__linux__)
    union {
        struct inotify_event align_ev;
        char buf[8192];
    } storage;

    for (;;) {
        ssize_t n = read(w->inotify_fd, storage.buf, sizeof(storage.buf));
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;

        size_t offset = 0;
        while (offset + sizeof(struct inotify_event) <= (size_t)n) {
            const struct inotify_event *ev = (const struct inotify_event *)(storage.buf + offset);
            size_t step = sizeof(struct inotify_event) + (size_t)ev->len;
            if (offset + step > (size_t)n) break;

            if ((ev->mask & IN_Q_OVERFLOW) != 0) {
                w->lost_events = 1;
                offset += step;
                continue;
            }

            size_t name_len = (ev->len > 0 && ev->name[0] != '\0') ? strnlen(ev->name, (size_t)ev->len) : 0;
            size_t current_watches = w->watch_len;
            for (size_t i = 0; i < current_watches; ++i) {
                if (w->watches[i].dead || w->watches[i].wd != ev->wd) continue;

                if ((ev->mask & IN_IGNORED) != 0) {
                    /* The directory is gone. */
                    if (w->watches[i].is_user) {
                        w->watches[i].wd = -1;
                        bhr_push_pending(w, w->watches[i].path, w->watches[i].path_len);
                    } else {
                        w->watches[i].dead = 1;
                    }
                } else if (w->watches[i].is_dir) {
                    if (name_len > 0) {
                        size_t full_len = 0;
                        char *full = bhr_join_path(w->watches[i].path, w->watches[i].path_len, ev->name, name_len, &full_len);
                        if (full) {
                            bhr_push_pending(w, full, full_len);
                            if (w->watches[i].recursive && (ev->mask & IN_ISDIR) &&
                                (ev->mask & (IN_CREATE | IN_MOVED_TO | IN_DELETE | IN_MOVED_FROM))) {
                                /* A watch follows its directory, so an older one no longer belongs to this path. */
                                bhr_forget_dir(w, full, full_len, 1);
                                if (ev->mask & (IN_CREATE | IN_MOVED_TO)) {
                                    int attached = 0;
                                    if (bhr_watch_internal(w, full, full_len, 1, 0)) {
                                        attached = bhr_linux_watch_subdirs(w, full, full_len, 1, 1, 0);
                                    } else {
                                        struct stat st;
                                        attached = (lstat(full, &st) != 0 && errno == ENOENT);
                                    }
                                    if (!attached) {
                                        w->lost_events = 1;
                                    }
                                }
                            }
                            free(full);
                        } else {
                            w->lost_events = 1;
                        }
                    } else {
                        bhr_push_pending(w, w->watches[i].path, w->watches[i].path_len);
                    }
                } else {
                    if (name_len == w->watches[i].leaf_len && w->watches[i].leaf_name &&
                        memcmp(ev->name, w->watches[i].leaf_name, name_len) == 0) {
                        bhr_push_pending(w, w->watches[i].path, w->watches[i].path_len);
                    }
                }
            }
            offset += step;
        }
    }
    bhr_linux_check_user(w);
#elif defined(__APPLE__)
    struct kevent events[64];
    struct timespec ts;
    ts.tv_sec = 0;
    ts.tv_nsec = 0;

    for (;;) {
        int n = kevent(w->kq_fd, NULL, 0, events, 64, &ts);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        for (int i = 0; i < n; ++i) {
            uint64_t wid = (uint64_t)(uintptr_t)events[i].udata;
            size_t idx = bhr_apple_find_by_id(w, wid);
            if (idx != SIZE_MAX) {
                BhrWatchEntry *entry = &w->watches[idx];
                if (!entry->is_dir) {
                    bhr_push_pending(w, entry->path, entry->path_len);
                } else {
                    entry->dir_dirty = 1;
                }
                if (!entry->is_user && (events[i].fflags & (NOTE_RENAME | NOTE_DELETE)) != 0) {
                    /* The scan of the parent watches whatever is at this path now. */
                    bhr_forget_dir(w, entry->path, entry->path_len, 1);
                }
            }
        }
        if (n < 64) break;
    }

    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    uint64_t now_ms = (uint64_t)now.tv_sec * 1000u + (uint64_t)now.tv_nsec / 1000000u;
    int scan_all = now_ms - w->last_scan_ms >= BHR_APPLE_SCAN_MS;
    if (scan_all) w->last_scan_ms = now_ms;
    size_t current_watches = w->watch_len;
    for (size_t i = 0; i < current_watches; ++i) {
        if (w->watches[i].dead || !w->watches[i].is_dir || !(scan_all || w->watches[i].dir_dirty)) continue;
        w->watches[i].dir_dirty = 0;
        bhr_apple_scan_dir_by_id(w, w->watches[i].watch_id, 1, 0);
    }
    bhr_sweep(w);
    bhr_apple_check_user(w);
#elif defined(_WIN32)
    for (size_t i = 0; i < w->watch_len; ++i) {
        BhrWatchEntry *entry = &w->watches[i];
        if (entry->dir_handle == INVALID_HANDLE_VALUE) {
            if (bhr_win_open(entry)) bhr_push_pending(w, entry->path, entry->path_len);
            continue;
        }
        if (!bhr_win_dir_matches(entry)) {
            /* The watched directory was removed, renamed away, or replaced. */
            bhr_win_close(entry);
            bhr_win_open(entry);
            bhr_push_pending(w, entry->path, entry->path_len);
            continue;
        }
        DWORD bytes_transferred = 0;
        if (!GetOverlappedResult(entry->dir_handle, entry->overlapped, &bytes_transferred, FALSE)) {
            if (GetLastError() == ERROR_IO_INCOMPLETE) continue;
            /* The directory is gone, or the system lost events. */
            entry->armed = 0;
            bhr_win_close(entry);
            bhr_win_open(entry);
            bhr_push_pending(w, entry->path, entry->path_len);
            continue;
        }
        entry->armed = 0;
        if (bytes_transferred == 0) {
            bhr_push_pending(w, entry->path, entry->path_len);
        } else {
            size_t total = (size_t)bytes_transferred;
            if (total > BHR_WIN_BUF_SIZE) total = BHR_WIN_BUF_SIZE;
            size_t hdr_size = offsetof(FILE_NOTIFY_INFORMATION, FileName);
            size_t offset = 0;
            while (offset < total) {
                if (hdr_size > total - offset) break;
                const FILE_NOTIFY_INFORMATION *fni = (const FILE_NOTIFY_INFORMATION *)(entry->buf + offset);
                size_t name_bytes = (size_t)fni->FileNameLength;
                if (name_bytes > total - offset - hdr_size) break;
                int wchars = (int)(name_bytes / sizeof(WCHAR));
                if (wchars > 0) {
                    int utf8_len = WideCharToMultiByte(CP_UTF8, 0, fni->FileName, wchars, NULL, 0, NULL, NULL);
                    if (utf8_len > 0) {
                        char *rel = (char *)malloc((size_t)utf8_len + 1u);
                        if (rel) {
                            WideCharToMultiByte(CP_UTF8, 0, fni->FileName, wchars, rel, utf8_len, NULL, NULL);
                            rel[utf8_len] = '\0';
                            for (int k = 0; k < utf8_len; ++k) {
                                if (rel[k] == '\\') rel[k] = '/';
                            }
                            if (entry->is_dir) {
                                int has_sep = (entry->path_len > 0 && (entry->path[entry->path_len - 1] == '/' || entry->path[entry->path_len - 1] == '\\'));
                                size_t full_len = entry->path_len + (has_sep ? 0u : 1u) + (size_t)utf8_len;
                                char *full = (char *)malloc(full_len + 1u);
                                if (full) {
                                    memcpy(full, entry->path, entry->path_len);
                                    size_t pos = entry->path_len;
                                    if (!has_sep) full[pos++] = '/';
                                    memcpy(full + pos, rel, (size_t)utf8_len);
                                    full[full_len] = '\0';
                                    /* A directory counts as modified when one of its entries changes, which has its own record. */
                                    int skip_dir_mod = 0;
                                    if (fni->Action == FILE_ACTION_MODIFIED) {
                                        DWORD full_attrs = bhr_win_get_attrs(full);
                                        if (full_attrs != INVALID_FILE_ATTRIBUTES && (full_attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
                                            skip_dir_mod = 1;
                                        }
                                    }
                                    if (!skip_dir_mod) {
                                        bhr_push_pending(w, full, full_len);
                                    }
                                    free(full);
                                }
                            } else if (entry->leaf_name && bhr_win_ieq(rel, (size_t)utf8_len, entry->leaf_name, entry->leaf_len)) {
                                bhr_push_pending(w, entry->path, entry->path_len);
                            }
                            free(rel);
                        }
                    }
                }
                if (fni->NextEntryOffset == 0) break;
                size_t step = (size_t)fni->NextEntryOffset;
                if (step < hdr_size || step > total - offset) break;
                offset += step;
            }
        }
        if (!bhr_win_arm(entry)) {
            bhr_win_close(entry);
            bhr_win_open(entry);
            bhr_push_pending(w, entry->path, entry->path_len);
        }
    }
#else
    for (size_t i = 0; i < w->watch_len; ++i) {
        struct stat st;
        if (stat(w->watches[i].path, &st) == 0) {
            int64_t mt = (int64_t)st.st_mtime;
            uint64_t sz = (uint64_t)st.st_size;
            if (!w->watches[i].valid || mt != w->watches[i].mtime_sec || sz != w->watches[i].size) {
                w->watches[i].mtime_sec = mt;
                w->watches[i].size = sz;
                w->watches[i].valid = 1;
                bhr_push_pending(w, w->watches[i].path, w->watches[i].path_len);
            }
        }
    }
#endif

    return (uint32_t)w->pending_len;
}

uint32_t bhr_watcher_get_len(uint64_t handle, uint32_t idx) {
    if (handle == 0) return 0;
    BhrWatcher *w = (BhrWatcher *)(uintptr_t)handle;
    if ((size_t)idx >= w->pending_len) return 0;
    return (uint32_t)w->pending[idx].len;
}

uint32_t bhr_watcher_copy_path(uint64_t handle, uint32_t idx, uint8_t *dst, size_t cap) {
    if (handle == 0 || !dst || cap == 0) return 0;
    BhrWatcher *w = (BhrWatcher *)(uintptr_t)handle;
    if ((size_t)idx >= w->pending_len) return 0;
    size_t len = w->pending[idx].len;
    if (len > cap) len = cap;
    memcpy(dst, w->pending[idx].data, len);
    return (uint32_t)len;
}
