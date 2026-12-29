# 隔离 Linux Flow 浏览器容器（P0，独立于主站应用镜像与禁网创作 runner）。
# 不安装非官方 StudioWright、Playwright 自动化框架、隐身规避或代理绕地区工具。
# 默认 Debian 13 (trixie) 官方 chromium（amd64/arm64 通用）；生产 amd64 可选 FLOW_BROWSER_CHANNEL=chrome。
FROM python:3.12-slim-trixie

ARG DEBIAN_MIRROR=
ARG FLOW_BROWSER_CHANNEL=chromium

RUN set -eux; \
    if [ -n "${DEBIAN_MIRROR}" ]; then \
        sed -i "s|//deb.debian.org|//${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        at-spi2-core \
        ca-certificates \
        curl \
        dbus-bin \
        dbus-daemon \
        dbus-x11 \
        ffmpeg \
        fonts-liberation \
        fonts-wqy-microhei \
        gnome-keyring \
        gnupg \
        libsecret-1-0 \
        openbox \
        procps \
        python3-pyatspi \
        tigervnc-standalone-server \
        tigervnc-tools \
        util-linux \
        x11-utils \
        xclip \
        xdotool; \
    rm -rf /var/lib/apt/lists/*

RUN set -eux; \
    apt-get update; \
    arch="$(dpkg --print-architecture)"; \
    if [ "${FLOW_BROWSER_CHANNEL}" = "chromium" ]; then \
        apt-get install -y --no-install-recommends chromium; \
    elif [ "${FLOW_BROWSER_CHANNEL}" = "chrome" ]; then \
        if [ "${arch}" != "amd64" ]; then \
            echo "FLOW_BROWSER_CHANNEL=chrome is only published for linux/amd64 (current: ${arch}); use chromium on arm64" >&2; \
            exit 1; \
        fi; \
        install -d -m 0755 /usr/share/keyrings; \
        curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
            | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg; \
        printf 'deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main\n' \
            > /etc/apt/sources.list.d/google-chrome.list; \
        apt-get update; \
        apt-get install -y --no-install-recommends google-chrome-stable; \
    else \
        echo "Unsupported FLOW_BROWSER_CHANNEL=${FLOW_BROWSER_CHANNEL} (expected chromium or chrome)" >&2; \
        exit 1; \
    fi; \
    command -v Xvnc vncpasswd vncconfig openbox flock ffprobe xdpyinfo dbus-daemon dbus-send gnome-keyring-daemon xdotool xclip /usr/bin/python3 >/dev/null; \
    /usr/bin/python3 -c "import pyatspi"; \
    rm -rf /var/lib/apt/lists/*

# 专用非 root 身份（UID/GID 1002，与 Frame 主站 1001 和创作 runner 彻底隔离）；
# /run/frame-flow-api 为 0755 独立 UDS 卷挂载点，供主站 1001 只读挂入连接 flow.sock（与 profile/vnc 卷彻底分离）。
RUN groupadd -g 1002 flowbrowser \
    && useradd -u 1002 -g flowbrowser -d /var/lib/frame-flow/home -s /usr/sbin/nologin flowbrowser \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow/profiles \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow/profiles/cloud-1 \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow/downloads \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow/state \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow/home \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow/xdg \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow/xdg/config \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /var/lib/frame-flow/cache \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /run/flow-browser \
    && install -d -o flowbrowser -g flowbrowser -m 0700 /run/flow-vnc \
    && install -d -o flowbrowser -g flowbrowser -m 0755 /run/frame-flow-api

COPY docker/flow-browser-entrypoint.sh /opt/frame-flow/entrypoint.sh
COPY scripts/ultra_media_common.py \
     scripts/flow_browser_contract.py \
     scripts/flow_browser_p0.py \
     scripts/flow_browser_api.py \
     scripts/flow_browser_ui.py \
     /opt/frame-flow/scripts/
RUN chmod 0555 /opt/frame-flow/entrypoint.sh \
               /opt/frame-flow/scripts/flow_browser_p0.py \
               /opt/frame-flow/scripts/flow_browser_api.py \
    && chmod 0444 /opt/frame-flow/scripts/ultra_media_common.py \
                  /opt/frame-flow/scripts/flow_browser_contract.py \
                  /opt/frame-flow/scripts/flow_browser_ui.py

# 关闭 Debian Chromium 浏览器级账号同步与 DICE（避免无 Google OAuth 密钥时重启触发 AccountReconcilor /Logout 清空 GAIA Cookie）；
# 仅写入 Debian chromium 受管策略路径，保留网页端正常 Google 登录 Cookie（Gaia cookies state: Allowed）。
RUN install -d -m 0755 /etc/chromium/policies/managed
COPY docker/flow-browser-policy.json /etc/chromium/policies/managed/frame-flow.json
RUN chmod 0644 /etc/chromium/policies/managed/frame-flow.json

ENV PYTHONUNBUFFERED=1 \
    PYTHONPATH=/opt/frame-flow:/opt/frame-flow/scripts \
    LANG=C.UTF-8 \
    STUDIOWRIGHT_HOME=/var/lib/frame-flow \
    FLOW_PROFILE=cloud-1 \
    FLOW_BROWSER_CHANNEL="${FLOW_BROWSER_CHANNEL}" \
    ULTRA_MEDIA_STATE_DIR=/var/lib/frame-flow/state \
    FLOW_BROWSER_API_SOCKET=/run/frame-flow-api/flow.sock \
    HOME=/var/lib/frame-flow/home \
    XDG_CONFIG_HOME=/var/lib/frame-flow/xdg/config \
    XDG_CACHE_HOME=/var/lib/frame-flow/cache \
    XDG_RUNTIME_DIR=/run/flow-browser \
    DISPLAY=:99

WORKDIR /opt/frame-flow
USER 1002:1002

HEALTHCHECK --interval=20s --timeout=10s --start-period=10s --retries=3 \
    CMD timeout -k 2 8 python3 /opt/frame-flow/scripts/flow_browser_p0.py healthcheck

ENTRYPOINT ["/opt/frame-flow/entrypoint.sh"]
CMD ["daemon"]
