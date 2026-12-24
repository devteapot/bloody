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
#include <unistd.h>
#elif defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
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
 * - Linux: non-blocking inotify_init1(IN_NONBLOCK | IN_CLOEXEC) with IN_DELETE,
 *   IN_MOVED_FROM, IN_Q_OVERFLOW handling, and recursive subdirectory watching.
 *   Single-file watches monitor the parent directory filtered by leaf filename
 *   so atomic rename-over-file writes keep delivering events across inode replacements.
 * - macOS: non-blocking kqueue() + EVFILT_VNODE with monotonic watch_id tracking,
 *   event-driven directory scanning (zero opendir/stat when kevent returns 0),
 *   child deletion emission, automatic re-arm on rename/delete, and recursive watching.
 * - Windows: overlapped ReadDirectoryChangesW supporting files, directories,
 *   recursive subtrees (bWatchSubtree = TRUE), and clean unwatch via CancelIo.
 * - Other platforms: stat mtime + size polling fallback.
 */

#define BHR_MAX_RECURSIVE_DEPTH 64

#if defined(__APPLE__)
typedef struct BhrDirChild {
    char *name;
    size_t name_len;
    int64_t mtime_sec;
    int64_t mtime_nsec;
    uint64_t size;
} BhrDirChild;
#elif defined(_WIN32)
#define BHR_WIN_BUF_SIZE 16384u
#endif

typedef struct BhrWatchEntry {
    char *path;
    size_t path_len;
    int recursive;
#if defined(__linux__)
    int wd;
    int is_dir;
    char *leaf_name;
    size_t leaf_len;
#elif defined(__APPLE__)
    uint64_t watch_id;
    int fd;
    int is_dir;
    int dir_dirty;
    BhrDirChild *children;
    size_t child_len;
#elif defined(_WIN32)
    HANDLE dir_handle;
    OVERLAPPED overlapped;
    uint8_t *buf;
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
} BhrPathItem;

typedef struct BhrWatcher {
#if defined(__linux__)
    int inotify_fd;
#elif defined(__APPLE__)
    int kq_fd;
    uint64_t next_watch_id;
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
    for (size_t i = 0; i < w->pending_len; ++i) {
        if (w->pending[i].len == len && memcmp(w->pending[i].data, path, len) == 0) {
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
#endif

static uint32_t bhr_watch_internal(BhrWatcher *w, const char *path, size_t len, int recursive);

#if defined(__linux__)
static void bhr_linux_watch_subdirs(BhrWatcher *w, const char *dir_path, size_t dir_len, int emit_initial, int depth) {
    if (depth >= BHR_MAX_RECURSIVE_DEPTH) return;
    DIR *dir = opendir(dir_path);
    if (!dir) return;

    struct dirent *de;
    while ((de = readdir(dir)) != NULL) {
        const char *name = de->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
        }
        size_t name_len = strlen(name);
        size_t full_len = 0;
        char *full = bhr_join_path(dir_path, dir_len, name, name_len, &full_len);
        if (!full) continue;
        struct stat st;
        if (lstat(full, &st) == 0) {
            // Files can arrive before the first inotify watch on a new directory.
            if (emit_initial) bhr_push_pending(w, full, full_len);
            if (S_ISDIR(st.st_mode) && bhr_watch_internal(w, full, full_len, 1)) {
                bhr_linux_watch_subdirs(w, full, full_len, emit_initial, depth + 1);
            }
        }
        free(full);
    }
    closedir(dir);
}

static void bhr_linux_free_entry(BhrWatcher *w, size_t idx) {
    int wd = w->watches[idx].wd;
    int shared = 0;
    for (size_t i = 0; i < w->watch_len; ++i) {
        if (i != idx && w->watches[i].wd == wd) {
            shared = 1;
            break;
        }
    }
    if (!shared && wd >= 0 && w->inotify_fd >= 0) {
        inotify_rm_watch(w->inotify_fd, wd);
    }
    free(w->watches[idx].leaf_name);
    free(w->watches[idx].path);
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
        if (w->watches[i].watch_id == watch_id) {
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

static void bhr_apple_watch_subdirs(BhrWatcher *w, const char *dir_path, size_t dir_len, int emit_initial, int depth) {
    if (depth >= BHR_MAX_RECURSIVE_DEPTH) return;
    DIR *dir = opendir(dir_path);
    if (!dir) return;

    struct dirent *de;
    while ((de = readdir(dir)) != NULL) {
        const char *name = de->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
        }
        size_t name_len = strlen(name);
        size_t full_len = 0;
        char *full = bhr_join_path(dir_path, dir_len, name, name_len, &full_len);
        if (!full) continue;
        struct stat st;
        if (lstat(full, &st) == 0) {
            if (S_ISDIR(st.st_mode)) {
                int already = 0;
                for (size_t k = 0; k < w->watch_len; ++k) {
                    if (w->watches[k].path_len == full_len && memcmp(w->watches[k].path, full, full_len) == 0) {
                        already = 1;
                        break;
                    }
                }
                if (bhr_watch_internal(w, full, full_len, 1)) {
                    if (emit_initial && !already) {
                        bhr_push_pending(w, full, full_len);
                    }
                    bhr_apple_watch_subdirs(w, full, full_len, emit_initial, depth + 1);
                }
            } else if (emit_initial) {
                bhr_push_pending(w, full, full_len);
            }
        }
        free(full);
    }
    closedir(dir);
}

static void bhr_apple_scan_dir_by_id(BhrWatcher *w, uint64_t watch_id, int emit_changes, int depth) {
    size_t idx = bhr_apple_find_by_id(w, watch_id);
    if (idx == SIZE_MAX) return;
    BhrWatchEntry *entry = &w->watches[idx];

    DIR *dir = opendir(entry->path);
    if (!dir) {
        if (emit_changes) {
            for (size_t i = 0; i < entry->child_len; ++i) {
                size_t full_len = 0;
                char *full = bhr_join_path(entry->path, entry->path_len, entry->children[i].name, entry->children[i].name_len, &full_len);
                if (full) {
                    bhr_push_pending(w, full, full_len);
                    free(full);
                }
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

    struct dirent *de;
    while ((de = readdir(dir)) != NULL) {
        const char *name = de->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
        }
        size_t name_len = strlen(name);
        size_t full_len = 0;
        char *full = bhr_join_path(entry->path, entry->path_len, name, name_len, &full_len);
        if (!full) continue;

        struct stat st;
        int64_t mt_sec = 0;
        int64_t mt_nsec = 0;
        uint64_t sz = 0;
        int child_is_dir = 0;
        if (lstat(full, &st) == 0) {
            mt_sec = (int64_t)st.st_mtimespec.tv_sec;
            mt_nsec = (int64_t)st.st_mtimespec.tv_nsec;
            sz = (uint64_t)st.st_size;
            child_is_dir = S_ISDIR(st.st_mode) ? 1 : 0;
        }

        if (emit_changes) {
            const BhrDirChild *prev = bhr_apple_find_child(entry->children, entry->child_len, name, name_len);
            if (!prev || prev->mtime_sec != mt_sec || prev->mtime_nsec != mt_nsec || prev->size != sz) {
                bhr_push_pending(w, full, full_len);
            }
            if (!prev && child_is_dir && entry->recursive && depth < BHR_MAX_RECURSIVE_DEPTH) {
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
                    free(full);
                }
            }
        }
    }

    bhr_apple_free_children(entry->children, entry->child_len);
    entry->children = next;
    entry->child_len = next_len;

    /* Watch newly created subdirectories after releasing pointer into w->watches */
    for (size_t i = 0; i < new_subdir_len; ++i) {
        if (bhr_watch_internal(w, new_subdirs[i], new_subdir_lens[i], 1)) {
            bhr_apple_watch_subdirs(w, new_subdirs[i], new_subdir_lens[i], 1, depth + 1);
        }
        free(new_subdirs[i]);
    }
    free(new_subdirs);
    free(new_subdir_lens);
}
#elif defined(_WIN32)
static int bhr_win_arm(BhrWatchEntry *entry) {
    if (!entry || entry->dir_handle == INVALID_HANDLE_VALUE || !entry->buf) return 0;
    ResetEvent(entry->overlapped.hEvent);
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
        &entry->overlapped,
        NULL
    );
    entry->armed = ok ? 1 : 0;
    return entry->armed;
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
    if (entry->dir_handle != INVALID_HANDLE_VALUE) {
        CancelIo(entry->dir_handle);
        CloseHandle(entry->dir_handle);
    }
    if (entry->overlapped.hEvent != NULL) {
        CloseHandle(entry->overlapped.hEvent);
    }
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

static uint32_t bhr_watch_internal(BhrWatcher *w, const char *path, size_t len, int recursive) {
    if (!w || !path || len == 0) return 0;

    for (size_t i = 0; i < w->watch_len; ++i) {
        if (w->watches[i].path_len == len && memcmp(w->watches[i].path, path, len) == 0) {
            if (recursive) {
                w->watches[i].recursive = 1;
            }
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
    uint32_t mask = IN_CLOSE_WRITE | IN_MODIFY | IN_MOVED_TO | IN_MOVED_FROM | IN_CREATE | IN_DELETE | IN_ATTRIB;
    struct stat st;
    if (stat(cpath, &st) != 0) {
        free(cpath);
        return 0;
    }
    int is_dir = S_ISDIR(st.st_mode) ? 1 : 0;
    int wd = -1;
    char *leaf_copy = NULL;
    size_t leaf_len = 0;

    if (is_dir) {
        wd = inotify_add_watch(w->inotify_fd, cpath, mask);
        if (wd < 0) {
            free(cpath);
            return 0;
        }
    } else {
        const char *last_slash = strrchr(cpath, '/');
        char *parent_dir = NULL;
        const char *leaf = cpath;
        if (last_slash) {
            leaf = last_slash + 1;
            size_t dir_len = (size_t)(last_slash - cpath);
            if (dir_len == 0) {
                parent_dir = (char *)malloc(2);
                if (parent_dir) {
                    parent_dir[0] = '/';
                    parent_dir[1] = '\0';
                }
            } else {
                parent_dir = (char *)malloc(dir_len + 1);
                if (parent_dir) {
                    memcpy(parent_dir, cpath, dir_len);
                    parent_dir[dir_len] = '\0';
                }
            }
        } else {
            parent_dir = (char *)malloc(2);
            if (parent_dir) {
                parent_dir[0] = '.';
                parent_dir[1] = '\0';
            }
        }
        leaf_len = strlen(leaf);
        leaf_copy = (char *)malloc(leaf_len + 1);
        if (!parent_dir || !leaf_copy || leaf_len == 0) {
            free(parent_dir);
            free(leaf_copy);
            free(cpath);
            return 0;
        }
        memcpy(leaf_copy, leaf, leaf_len + 1);
        wd = inotify_add_watch(w->inotify_fd, parent_dir, mask);
        free(parent_dir);
        if (wd < 0) {
            free(leaf_copy);
            free(cpath);
            return 0;
        }
    }

    BhrWatchEntry *entry = &w->watches[w->watch_len++];
    entry->path = cpath;
    entry->path_len = len;
    entry->recursive = (is_dir && recursive) ? 1 : 0;
    entry->wd = wd;
    entry->is_dir = is_dir;
    entry->leaf_name = leaf_copy;
    entry->leaf_len = leaf_len;
    return 1;
#elif defined(__APPLE__)
    int fd = open(cpath, O_EVTONLY);
    if (fd < 0) {
        free(cpath);
        return 0;
    }
    struct stat st;
    int is_dir = (fstat(fd, &st) == 0 && S_ISDIR(st.st_mode)) ? 1 : 0;
    uint64_t wid = w->next_watch_id++;
    struct kevent kev;
    EV_SET(
        &kev,
        (uintptr_t)fd,
        EVFILT_VNODE,
        EV_ADD | EV_CLEAR,
        NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_RENAME | NOTE_DELETE,
        0,
        (void *)(uintptr_t)wid
    );
    if (kevent(w->kq_fd, &kev, 1, NULL, 0, NULL) < 0) {
        close(fd);
        free(cpath);
        return 0;
    }
    BhrWatchEntry *entry = &w->watches[w->watch_len++];
    entry->path = cpath;
    entry->path_len = len;
    entry->recursive = (is_dir && recursive) ? 1 : 0;
    entry->watch_id = wid;
    entry->fd = fd;
    entry->is_dir = is_dir;
    entry->dir_dirty = 0;
    entry->children = NULL;
    entry->child_len = 0;
    if (is_dir) {
        bhr_apple_scan_dir_by_id(w, wid, 0, 0);
    }
    return 1;
#elif defined(_WIN32)
    DWORD attrs = GetFileAttributesA(cpath);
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

    HANDLE dh = CreateFileA(
        watch_dir,
        FILE_LIST_DIRECTORY,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
        NULL
    );
    free(watch_dir);
    if (dh == INVALID_HANDLE_VALUE) {
        free(leaf_copy);
        free(cpath);
        return 0;
    }

    HANDLE ev = CreateEventA(NULL, TRUE, FALSE, NULL);
    uint8_t *buf = (uint8_t *)malloc(BHR_WIN_BUF_SIZE);
    if (!ev || !buf) {
        if (ev) CloseHandle(ev);
        free(buf);
        CloseHandle(dh);
        free(leaf_copy);
        free(cpath);
        return 0;
    }

    BhrWatchEntry *entry = &w->watches[w->watch_len++];
    memset(entry, 0, sizeof(BhrWatchEntry));
    entry->path = cpath;
    entry->path_len = len;
    entry->recursive = (is_dir && recursive) ? 1 : 0;
    entry->dir_handle = dh;
    entry->overlapped.hEvent = ev;
    entry->buf = buf;
    entry->is_dir = is_dir;
    entry->leaf_name = leaf_copy;
    entry->leaf_len = leaf_len;
    if (!bhr_win_arm(entry)) {
        bhr_remove_watch_at(w, w->watch_len - 1u);
        return 0;
    }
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
    return bhr_watch_internal(w, (const char *)path, len, 0);
}

uint32_t bhr_watcher_watch_recursive(uint64_t handle, const uint8_t *path, size_t len) {
    if (handle == 0 || !path || len == 0) return 0;
    BhrWatcher *w = (BhrWatcher *)(uintptr_t)handle;
    if (!bhr_watch_internal(w, (const char *)path, len, 1)) {
        return 0;
    }
#if defined(__linux__)
    char *cpath = (char *)malloc(len + 1u);
    if (cpath) {
        memcpy(cpath, path, len);
        cpath[len] = '\0';
        struct stat st;
        if (stat(cpath, &st) == 0 && S_ISDIR(st.st_mode)) {
            bhr_linux_watch_subdirs(w, cpath, len, 0, 0);
        }
        free(cpath);
    }
#elif defined(__APPLE__)
    char *cpath = (char *)malloc(len + 1u);
    if (cpath) {
        memcpy(cpath, path, len);
        cpath[len] = '\0';
        struct stat st;
        if (stat(cpath, &st) == 0 && S_ISDIR(st.st_mode)) {
            bhr_apple_watch_subdirs(w, cpath, len, 0, 0);
        }
        free(cpath);
    }
#endif
    return 1;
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
            if (bhr_is_descendant_path((const char *)path, len, w->watches[i].path, w->watches[i].path_len)) {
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
                for (size_t i = 0; i < w->watch_len; ++i) {
                    bhr_push_pending(w, w->watches[i].path, w->watches[i].path_len);
                }
                offset += step;
                continue;
            }

            size_t name_len = (ev->len > 0 && ev->name[0] != '\0') ? strnlen(ev->name, (size_t)ev->len) : 0;
            size_t current_watches = w->watch_len;
            for (size_t i = 0; i < current_watches; ++i) {
                if (w->watches[i].wd != ev->wd) continue;

                if (w->watches[i].is_dir) {
                    if (name_len > 0) {
                        size_t full_len = 0;
                        char *full = bhr_join_path(w->watches[i].path, w->watches[i].path_len, ev->name, name_len, &full_len);
                        if (full) {
                            bhr_push_pending(w, full, full_len);
                            if (w->watches[i].recursive && (ev->mask & (IN_CREATE | IN_MOVED_TO)) && (ev->mask & IN_ISDIR)) {
                                if (bhr_watch_internal(w, full, full_len, 1)) {
                                    bhr_linux_watch_subdirs(w, full, full_len, 1, 0);
                                }
                            }
                            free(full);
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
#elif defined(__APPLE__)
    struct kevent events[64];
    struct timespec ts;
    ts.tv_sec = 0;
    ts.tv_nsec = 0;

    uint64_t *dirty_ids = NULL;
    size_t dirty_len = 0;
    size_t dirty_cap = 0;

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
                } else if (!entry->dir_dirty) {
                    entry->dir_dirty = 1;
                    if (dirty_len == dirty_cap) {
                        size_t ncap = dirty_cap == 0 ? 8u : dirty_cap * 2u;
                        uint64_t *grown = (uint64_t *)realloc(dirty_ids, ncap * sizeof(uint64_t));
                        if (grown) {
                            dirty_ids = grown;
                            dirty_cap = ncap;
                        }
                    }
                    if (dirty_len < dirty_cap) {
                        dirty_ids[dirty_len++] = wid;
                    }
                }
                if ((events[i].fflags & (NOTE_RENAME | NOTE_DELETE)) != 0) {
                    int new_fd = open(entry->path, O_EVTONLY);
                    if (new_fd >= 0) {
                        if (entry->fd >= 0) close(entry->fd);
                        entry->fd = new_fd;
                        struct kevent rearm;
                        EV_SET(
                            &rearm,
                            (uintptr_t)new_fd,
                            EVFILT_VNODE,
                            EV_ADD | EV_CLEAR,
                            NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_RENAME | NOTE_DELETE,
                            0,
                            (void *)(uintptr_t)wid
                        );
                        kevent(w->kq_fd, &rearm, 1, NULL, 0, NULL);
                    } else if (entry->fd >= 0) {
                        close(entry->fd);
                        entry->fd = -1;
                    }
                }
            }
        }
        if (n < 64) break;
    }

    /* Scan ONLY directories whose vnode fired in kevent (zero scans when kevent returned 0) */
    for (size_t i = 0; i < dirty_len; ++i) {
        size_t idx = bhr_apple_find_by_id(w, dirty_ids[i]);
        if (idx != SIZE_MAX) {
            w->watches[idx].dir_dirty = 0;
            bhr_apple_scan_dir_by_id(w, dirty_ids[i], 1, 0);
        }
    }
    free(dirty_ids);
#elif defined(_WIN32)
    for (size_t i = 0; i < w->watch_len; ++i) {
        BhrWatchEntry *entry = &w->watches[i];
        if (!entry->armed) continue;
        DWORD bytes_transferred = 0;
        if (!GetOverlappedResult(entry->dir_handle, &entry->overlapped, &bytes_transferred, FALSE)) {
            continue;
        }
        if (bytes_transferred == 0) {
            bhr_push_pending(w, entry->path, entry->path_len);
        } else {
            size_t offset = 0;
            while (offset < (size_t)bytes_transferred) {
                const FILE_NOTIFY_INFORMATION *fni = (const FILE_NOTIFY_INFORMATION *)(entry->buf + offset);
                int wchars = (int)(fni->FileNameLength / sizeof(WCHAR));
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
                                bhr_push_pending(w, full, full_len);
                                free(full);
                            }
                        } else if (entry->leaf_name && bhr_win_ieq(rel, (size_t)utf8_len, entry->leaf_name, entry->leaf_len)) {
                            bhr_push_pending(w, entry->path, entry->path_len);
                        }
                        free(rel);
                    }
                }
                if (fni->NextEntryOffset == 0) break;
                offset += (size_t)fni->NextEntryOffset;
            }
        }
        bhr_win_arm(entry);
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
