// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * opentrack — the goggles' head orientation as OpenTrack's "UDP over network" input.
 *
 * The head attitude is core.hub's IMU topic (tg_hub.h); the MCU stream runs only while this
 * program is subscribed, and it subscribes only while someone wants the data: a PC address in the
 * settings (UDP from the goggles, over the Network mod's link or USB's RNDIS) or a client on the
 * link stream (stream.sock, tg_stream.h) that `tg run opentrack` opens over USB and relays to UDP.
 * Both carry the same 48 bytes: six little-endian doubles x, y, z (cm), yaw, pitch, roll (degrees).
 * The host's side of the stream may send 'R' to recenter.
 *
 *   opentrack            start; a tap on its switch stops a running one (TG_LAUNCHED_BY=menu)
 *   opentrack serve      start and stay, as a tap does, replacing a running one (a host's switch on)
 *   opentrack recenter   ask the running one to recenter (SIGUSR1)
 *
 * Started otherwise by a launch request (a host) it serves that host and ends with its last client.
 * A stream client ends it with the quit byte.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include "tg_contract.h"
#include "tg_opentrack_contract.h"
#include "tg_hub.h"
#include "tg_status.h"
#include "tg_stream.h"

#define PACKET TG_OPENTRACK_PACKET_BYTES
#define MAX_CLIENTS TG_OPENTRACK_CLIENTS_MAX

_Static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "the packet is little-endian");

static volatile sig_atomic_t g_exit, g_recenter_req;
static int g_recenter = 1;                  /* the next sample defines "straight ahead" */
static float g_yaw0;
static FILE *g_log;

typedef struct { char host[48]; int port, send; } cfg_t;

static int g_udp = -1;                      /* UDP socket while a PC address is set */
static struct sockaddr_in g_to;
static cfg_t g_cfg;

static int g_clients[MAX_CLIENTS], g_nclients;
static int g_hub = -1, g_hub_ok;
static uint64_t g_hub_next, g_samples;
static char g_status[TG_HOME_STATUS_MAX];

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static const char *run_path(const char *name) {
    static char p[4][256];
    static int i;
    const char *d = getenv("TG_RUN_DIR");
    char *out = p[i++ & 3];
    snprintf(out, sizeof p[0], "%s/%s", d && *d ? d : TG_PATH_RUN "/opentrack", name);
    return out;
}

static void vlog(const char *fmt, ...) {
    if (!g_log) return;
    va_list ap;
    va_start(ap, fmt);
    fprintf(g_log, "%llu ", (unsigned long long)now_ms());
    vfprintf(g_log, fmt, ap);
    fputc('\n', g_log);
    fflush(g_log);
    va_end(ap);
}

static void on_signal(int sig) {
    if (sig == SIGUSR1) g_recenter_req = 1;
    else g_exit = 1;
}

/* ---- settings ------------------------------------------------------------------------------ */

static int conf_value(const char *text, const char *key, char *out, size_t n) {
    size_t k = strlen(key);
    for (const char *l = text; l && *l; l = strchr(l, '\n') ? strchr(l, '\n') + 1 : NULL) {
        if (strncmp(l, key, k) || l[k] != '=') continue;
        size_t len = strcspn(l + k + 1, "\n");
        if (len >= n) len = n - 1;
        memcpy(out, l + k + 1, len);
        out[len] = 0;
        return 1;
    }
    return 0;
}

/* $TG_CONFIG_FILE: send (UDP from the goggles on or off), host (the PC's IPv4 address, empty: no UDP) and port */
static void read_config(cfg_t *c) {
    char text[TG_OPENTRACK_CONFIG_MAX], v[48];
    const char *env = getenv("TG_CONFIG_FILE");
    char path[256];
    snprintf(path, sizeof path, "%s", env && *env ? env : TG_PATH_CONFIG "/opentrack.conf");
    memset(c, 0, sizeof *c);
    c->port = TG_OPENTRACK_DEFAULT_PORT;
    c->send = 1;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    ssize_t n = fd < 0 ? -1 : read(fd, text, sizeof text - 1);
    if (fd >= 0) close(fd);
    if (n <= 0) return;
    text[n] = 0;
    if (conf_value(text, "send", v, sizeof v)) c->send = strcmp(v, "0") != 0;
    if (conf_value(text, "host", c->host, sizeof c->host)) {
        char *s = c->host;
        while (*s == ' ') s++;
        memmove(c->host, s, strlen(s) + 1);
        for (size_t i = strlen(c->host); i && c->host[i - 1] == ' '; ) c->host[--i] = 0;
    }
    if (conf_value(text, "port", v, sizeof v)) {
        char *end;
        long p = strtol(v, &end, 10);
        if (*v && !*end && p >= 1 && p <= 65535) c->port = (int)p;
        else vlog("port %s is not 1 to 65535: using %d", v, c->port);
    }
}

static void apply_config(void) {
    cfg_t c;
    read_config(&c);
    if (!memcmp(&c, &g_cfg, sizeof c)) return;
    g_cfg = c;
    if (g_udp >= 0) { close(g_udp); g_udp = -1; }
    if (!c.send) { vlog("sending from the goggles is off"); return; }
    if (!c.host[0]) { vlog("no UDP target (host is empty)"); return; }
    memset(&g_to, 0, sizeof g_to);
    g_to.sin_family = AF_INET;
    g_to.sin_port = htons((uint16_t)c.port);
    if (inet_pton(AF_INET, c.host, &g_to.sin_addr) != 1) {
        vlog("host %s is not an IPv4 address: no UDP target", c.host);
        return;
    }
    g_udp = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (g_udp < 0) { vlog("cannot open a UDP socket: %s", strerror(errno)); return; }
    vlog("sending UDP to %s:%d", c.host, c.port);
}

/* ---- the head ------------------------------------------------------------------------------ */

static void pack(uint8_t out[PACKET], float yaw, float pitch, float roll) {
    const double v[6] = { 0, 0, 0, yaw, pitch, roll };
    memcpy(out, v, sizeof v);
}

static void drop_client(int i) {
    close(g_clients[i]);
    g_clients[i] = g_clients[--g_nclients];
    vlog("stream client left (%d left)", g_nclients);
}

static void on_sample(const tg_hub_imu *s) {
    float yaw, pitch, roll;
    tg_hub_imu_ypr(s, &yaw, &pitch, &roll);   /* degrees: + right, + up, + right ear down */
    if (g_recenter) { g_yaw0 = yaw; g_recenter = 0; vlog("recentered"); }
    yaw -= g_yaw0;
    while (yaw > 180.f) yaw -= 360.f;
    while (yaw < -180.f) yaw += 360.f;
    uint8_t b[PACKET];
    pack(b, yaw, pitch, roll);
    g_samples++;
    g_hub_ok = 1;
    if (g_udp >= 0) (void)!sendto(g_udp, b, sizeof b, MSG_DONTWAIT, (struct sockaddr *)&g_to, sizeof g_to);
    for (int i = 0; i < g_nclients; i++) {
        /* a client that does not keep up loses samples, not the stream: only the newest matter */
        ssize_t w = send(g_clients[i], b, sizeof b, MSG_DONTWAIT | MSG_NOSIGNAL);
        if (w == (ssize_t)sizeof b || (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK))) continue;
        drop_client(i--);
    }
}

/* ---- the hub ------------------------------------------------------------------------------- */

static void hub_close(void) {
    if (g_hub < 0) return;
    tg_hub_unsubscribe(g_hub, TG_HUB_TOPIC_IMU);
    tg_hub_close(g_hub);
    g_hub = -1;
    g_hub_ok = 0;
    vlog("unsubscribed from the hub's IMU");
}

static void hub_update(int wanted, uint64_t t) {
    static int warned;
    if (!wanted) { hub_close(); return; }
    if (g_hub >= 0 || t < g_hub_next) return;
    g_hub_next = t + TG_OPENTRACK_HUB_RETRY_MS;
    tg_hub_welcome w;
    int st = 0, ver = 0;
    int fd = tg_hub_open_v("opentrack", &w, &st, &ver);
    if (fd >= 0 && (st = tg_hub_subscribe(fd, TG_HUB_TOPIC_IMU)) != TG_HUB_OK) { tg_hub_close(fd); fd = -1; }
    if (fd < 0) {
        if (!warned++) {
            if (st == TG_HUB_E_VERSION) vlog("the hub speaks protocol %d, this program %d: no head tracking", ver, TG_HUB_VERSION);
            else vlog("%s (%s): no head tracking until a hub answers", tg_hub_strerror(st), strerror(errno));
        }
        return;
    }
    warned = 0;
    g_hub = fd;
    g_recenter = 1;
    vlog("subscribed to the hub's IMU (hub pid %u)", w.hub_pid);
}

static void hub_read(uint64_t t) {
    tg_hub_msg m;
    int r;
    while (g_hub >= 0 && (r = tg_hub_recv(g_hub, &m, 0)) != 0) {
        if (r < 0) {
            vlog("hub connection lost; retrying");
            tg_hub_close(g_hub);
            g_hub = -1;
            g_hub_ok = 0;
            g_hub_next = t + TG_OPENTRACK_HUB_RETRY_MS;
        } else if (m.hdr.type == TG_HUB_SAMPLE && m.hdr.topic == TG_HUB_TOPIC_IMU) {
            on_sample(&m.u.imu);
        } else if (m.hdr.type == TG_HUB_EVENT) {
            g_hub_ok = 0;
            vlog("hub: %s", tg_hub_strerror(m.hdr.status));
        }
    }
}

/* ---- Home ---------------------------------------------------------------------------------- */

static void status_put(int wanted) {
    static const char *const tones[] = { "grey", "green", "amber", "red", "blue" };
    int tone = TG_TONE_BLUE;
    const char *value = "Idle", *shortv = "On";
    char detail[TG_STATUS_TEXT] = "Set a PC address, or run tg run opentrack";
    if (wanted) {
        tone = g_hub_ok ? TG_TONE_GREEN : TG_TONE_AMBER;
        value = g_hub_ok ? "Tracking" : "Waiting for the hub";
        shortv = g_hub_ok ? "Tracking" : "On";
        int n = 0;
        detail[0] = 0;
        if (g_udp >= 0) n = snprintf(detail, sizeof detail, "UDP %s:%d", g_cfg.host, g_cfg.port);
        if (g_nclients) snprintf(detail + n, sizeof detail - (size_t)n, "%s%d on USB", n ? ", " : "", g_nclients);
    }
    char text[TG_HOME_STATUS_MAX];
    int self = tg_status_self(text, sizeof text);
    if (self < 0 || (size_t)self >= sizeof text) return;
    char count[12] = "-";
    if (g_nclients) snprintf(count, sizeof count, "%d", g_nclients);
    int n = snprintf(text + self, sizeof text - (size_t)self, "tone=%s\nvalue=%s\ndetail=%s\nshort=%s\npill=person %s %s\n",
                     tones[tone], value, detail, shortv, tones[tone], count);
    for (int i = 0; i < g_nclients && n > 0 && (size_t)(self + n) < sizeof text; i++)
        n += snprintf(text + self + n, sizeof text - (size_t)(self + n), "viewer=USB\tstream\n");
    if (n < 0 || (size_t)(self + n) >= sizeof text || !strcmp(text, g_status)) return;
    if (tg_status_store(run_path(TG_HOME_STATUS), text) == 0) memcpy(g_status, text, (size_t)(self + n) + 1);
    else vlog("cannot write the status: %s", strerror(errno));
}

/* ---- the one running instance --------------------------------------------------------------- */

static int g_lock = -1;

static pid_t lock_pid(void) {
    char b[16] = "";
    ssize_t n = pread(g_lock, b, sizeof b - 1, 0);
    return n > 0 ? (pid_t)atoi(b) : 0;
}

static int wait_lock(int ms) {
    for (int i = 0; i < ms / 50; i++) {
        if (flock(g_lock, LOCK_EX | LOCK_NB) == 0) return 1;
        usleep(50000);
    }
    return flock(g_lock, LOCK_EX | LOCK_NB) == 0;
}

/* 0: this program holds the lock; 1: it only stopped the running one (a tap); -1: it would not exit */
static int claim(int tap) {
    g_lock = open(run_path(TG_OPENTRACK_LOCK_FILE), O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (g_lock < 0) return -1;
    int stopped = 0;
    if (flock(g_lock, LOCK_EX | LOCK_NB) < 0) {
        pid_t old = lock_pid();
        if (old > 1) kill(old, SIGTERM);
        if (!wait_lock(TG_OPENTRACK_TAKEOVER_MS)) {
            if (old > 1) kill(old, SIGKILL);   /* its hub subscription ends with its socket */
            if (!wait_lock(TG_OPENTRACK_TAKEOVER_MS)) return -1;
        }
        stopped = tap;
    }
    if (stopped) { flock(g_lock, LOCK_UN); return 1; }
    char b[16];
    int n = snprintf(b, sizeof b, "%d\n", (int)getpid());
    if (ftruncate(g_lock, 0) == 0) (void)!pwrite(g_lock, b, (size_t)n, 0);
    return 0;
}

static int recenter_running(void) {
    g_lock = open(run_path(TG_OPENTRACK_LOCK_FILE), O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (g_lock < 0 || flock(g_lock, LOCK_EX | LOCK_NB) == 0) {
        fprintf(stderr, "opentrack is not running\n");
        return 1;
    }
    pid_t pid = lock_pid();
    if (pid <= 1 || kill(pid, SIGUSR1) < 0) {
        fprintf(stderr, "cannot reach opentrack (pid %d)\n", (int)pid);
        return 1;
    }
    return 0;
}

/* A pid in `path`: with the lines tg_status_self adds for the menu's switch (state), the pid
 * alone for core.link's Launch (ready). */
static void marker_write(const char *path, int plain) {
    char text[128];
    int n = plain ? snprintf(text, sizeof text, "%d\n", (int)getpid()) : tg_status_self(text, sizeof text);
    if (n < 0 || (size_t)n >= sizeof text || tg_status_store(path, text) < 0)
        vlog("cannot write %s: %s", path, strerror(errno));
}

static void marker_remove(const char *path) {
    char text[128] = "";
    if (tg_status_read(path, text, sizeof text) == 0) {
        const char *p = strstr(text, "pid=");
        if (atoi(p ? p + 4 : text) == (int)getpid()) unlink(path);
    }
}

/* ---- main ---------------------------------------------------------------------------------- */

static void open_log(void) {
    const char *path = run_path(TG_OPENTRACK_LOG_FILE);
    char prev[300];
    snprintf(prev, sizeof prev, "%s.1", path);
    rename(path, prev);
    g_log = fopen(path, "we");
}

static void serve(int sls, int session) {
    char state[256], ready[256];
    snprintf(state, sizeof state, "%s", run_path(TG_OPENTRACK_STATE_FILE));
    snprintf(ready, sizeof ready, "%s", run_path(TG_FILE_APP_READY));
    marker_write(state, 0);
    marker_write(ready, 1);
    uint64_t started = now_ms();
    int had_client = 0;
    apply_config();
    uint64_t next_cfg = now_ms() + 1000;
    while (!g_exit) {
        uint64_t t = now_ms();
        if (t >= next_cfg) { apply_config(); next_cfg = t + 1000; }
        if (g_recenter_req) { g_recenter_req = 0; g_recenter = 1; }
        int wanted = g_udp >= 0 || g_nclients > 0;
        hub_update(wanted, t);
        if (!wanted) g_hub_ok = 0;
        status_put(wanted);
        if (session && had_client && !g_nclients) { vlog("the last client left: exiting"); break; }
        if (session && !had_client && t - started >= TG_OPENTRACK_FIRST_CLIENT_MS) {
            vlog("no client within %d s: exiting", TG_OPENTRACK_FIRST_CLIENT_MS / 1000);
            break;
        }
        struct pollfd pf[2 + MAX_CLIENTS];
        int n = 0;
        pf[n++] = (struct pollfd){ .fd = sls, .events = POLLIN };
        pf[n++] = (struct pollfd){ .fd = g_hub, .events = POLLIN };      /* -1: ignored */
        for (int i = 0; i < g_nclients; i++) pf[n++] = (struct pollfd){ .fd = g_clients[i], .events = POLLIN };
        if (poll(pf, (nfds_t)n, 100) < 0) continue;
        t = now_ms();
        if (pf[1].revents) hub_read(t);
        for (int i = g_nclients - 1; i >= 0; i--) {
            if (!(pf[2 + i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
            uint8_t in[64];
            ssize_t r = recv(g_clients[i], in, sizeof in, MSG_DONTWAIT);
            if (r == 0 || (r < 0 && errno != EAGAIN && errno != EINTR)) { drop_client(i); continue; }
            for (ssize_t k = 0; k < r; k++)
                if (in[k] == TG_OPENTRACK_RECENTER_BYTE) g_recenter = 1;
                else if (in[k] == TG_OPENTRACK_QUIT_BYTE) { vlog("a client asked to quit"); g_exit = 1; }
        }
        if (pf[0].revents & POLLIN) {
            int c = tg_stream_accept(sls, 0);
            if (c >= 0 && g_nclients < MAX_CLIENTS) {
                g_clients[g_nclients++] = c;
                had_client = 1;
                vlog("stream client joined (%d)", g_nclients);
            } else if (c >= 0) close(c);
        }
    }
    hub_close();
    unlink(run_path(TG_HOME_STATUS));
    marker_remove(ready);
    marker_remove(state);
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "recenter")) return recenter_running();
    int serve_on = argc == 2 && !strcmp(argv[1], "serve");
    if (argc != 1 && !serve_on) {
        fprintf(stderr, "usage: %s [serve | recenter]\n", argv[0]);
        return 2;
    }
    const char *by = getenv("TG_LAUNCHED_BY");
    int tap = by && !strcmp(by, "menu");
    int stays = tap || serve_on;
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;                  /* no SA_RESTART: poll returns */
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGUSR1, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    int c = claim(tap && !serve_on);
    if (c < 0) {
        fprintf(stderr, "[opentrack] the running one does not exit\n");
        return 1;
    }
    if (c > 0) {
        fprintf(stderr, "[opentrack] stopped the running one\n");
        return 0;
    }
    open_log();
    int sls = tg_stream_listen("opentrack");
    if (sls < 0) {
        vlog("cannot offer the link stream: %s", strerror(errno));
        if (!stays) return 1;                    /* a host asked for the stream */
    }
    vlog("opentrack starting (%s)", stays ? "switched on" : "asked by a host");
    serve(sls, !stays);
    if (sls >= 0) close(sls);
    for (int i = 0; i < g_nclients; i++) close(g_clients[i]);
    vlog("exiting");
    if (g_log) fclose(g_log);
    return 0;
}
