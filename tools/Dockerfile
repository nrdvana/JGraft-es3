# This docker image contains everything needed for development and testing
# of the library.  It includes a modern Node.js for running tools, an old
# Node.js for testing compatibility, PhantomJS which is a headless browser
# running an old version of Google's v8 engine, Terser for minifying the
# library, perl for the 'prove' command, and Mojolicious for serving the test
# directory to any browser you want to run manual tests with.

FROM debian:13

RUN apt-get update && apt-get install -y \
      ca-certificates fontconfig \
      bzip2 gzip unzip zip curl gosu jq lsof procps linux-perf git \
      nodejs node-corepack npm\
      perl libmojolicious-perl \
 && rm -rf /var/lib/apt/lists/*

# Pin the standalone CLI so size comparisons use the same minifier version.
ENV TERSER_VERSION=5.44.0
RUN npm install --global --no-audit --no-fund "terser@${TERSER_VERSION}" \
    && npm cache clean --force \
    && terser --version

# Download PhantomJS 1.9.2
ENV PHANTOM_VERSION=1.9.2
ENV PHANTOM_DIST=phantomjs-${PHANTOM_VERSION}-linux-x86_64
RUN cd /tmp \
    && curl -fL https://storage.googleapis.com/google-code-archive-downloads/v2/code.google.com/phantomjs/${PHANTOM_DIST}.tar.bz2 \
       | tar xj \
    && mv ${PHANTOM_DIST}/bin/phantomjs /usr/local/bin/phantomjs \
    && chmod +x /usr/local/bin/phantomjs \
    && rm -rf /tmp/${PHANTOM_DIST}*

# Keep legacy Node separate from the system Node and omit its bundled npm.
# Prepend /opt/node-0.10/bin to PATH when using TESTJS=node with this engine.
ENV NODE_010_VERSION=0.10.48
RUN cd /tmp \
    && curl -fL https://nodejs.org/dist/v${NODE_010_VERSION}/node-v${NODE_010_VERSION}-linux-x64.tar.gz \
       -o node-0.10.tar.gz \
    && echo '82f5fe186349ca69d8889d1079dbb86ae77ce54fce5282b806c359ce360cec7b  node-0.10.tar.gz' \
       | sha256sum -c - \
    && mkdir -p /opt/node-0.10 \
    && tar xzf node-0.10.tar.gz -C /opt/node-0.10 --strip-components=1 \
       node-v${NODE_010_VERSION}-linux-x64/bin/node \
    && ln -s /opt/node-0.10/bin/node /usr/local/bin/node-0.10 \
    && /opt/node-0.10/bin/node --version \
    && rm node-0.10.tar.gz

# Opera 9.23 (2007), the closest desktop release to the Opera 9.30 inside the
# Nintendo Wii, for testing against an engine older than any WebKit.  Opera's
# own archive starts at 10.5; this is the package openSUSE 10.3 shipped, taken
# from the mirror of discontinued releases.  It is a 32-bit binary linked
# against Qt 3, which Debian no longer has, so Qt and the image libraries of
# its day come from the same openSUSE release and everything else from
# Debian's i386 architecture.  It is unpacked under /opt/opera-9 and nothing
# of it is on the default library path.
# Opera 9 has no headless mode: tests run it on Xvfb (ui/rtable/t/lib/run-browser.pl).
# Opera is proprietary; do not publish an image that contains it.
RUN dpkg --add-architecture i386 && apt-get update && apt-get install -y \
      xvfb xdotool fonts-dejavu-core rpm2cpio cpio \
      libc6:i386 libstdc++6:i386 zlib1g:i386 \
      libx11-6:i386 libxext6:i386 libxt6:i386 libsm6:i386 libice6:i386 \
      libxrender1:i386 libxft2:i386 libfontconfig1:i386 libfreetype6:i386 \
      libxcursor1:i386 libxrandr2:i386 libxinerama1:i386 libxi6:i386 \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -m 1777 -p /tmp/.X11-unix

ENV OPERA9_VERSION=9.23-20070809.6
ENV OPERA9_MIRROR=https://ftp5.gwdg.de/pub/opensuse/discontinued/distribution/10.3/repo
RUN mkdir /opt/opera-9 && cd /opt/opera-9 \
    && curl -fLO ${OPERA9_MIRROR}/non-oss/suse/x86_64/opera-9.23-15.x86_64.rpm \
    && for p in qt3-3.3.8-76 libpng-1.2.18-15 libjpeg-6.2.0-812 libmng-1.0.10-14 liblcms-1.16-39; do \
         curl -fLO ${OPERA9_MIRROR}/oss/suse/i586/$p.i586.rpm || exit 1; \
       done \
    && printf '%s  %s\n' \
       d1e095acb1df8ad23d043558db16ef21e1859968b433d4ecb29e95c38951184a opera-9.23-15.x86_64.rpm \
       82acaa09b990bd9cebb7cbf2c7984e517988cd2aef9647c28fa4aeb321edb3e7 qt3-3.3.8-76.i586.rpm \
       d94ff75c86250f250660f69da81a962ed6dbd2d753428a0770269ac4a3f92dec libpng-1.2.18-15.i586.rpm \
       3f9fa7fe6e6ad28443da0ca45d259237e69cfdfa8b0bef314fd234eeb0ef192f libjpeg-6.2.0-812.i586.rpm \
       59b4fa965cfffb9a38c6f100435b12332992df83d292b32d07e0cad006c6b37c libmng-1.0.10-14.i586.rpm \
       1320955457c9e053529ba9554a83b0fbd0e17db2eca4e2e443355858029bc58d liblcms-1.16-39.i586.rpm \
       | sha256sum -c - \
    && for r in *.rpm; do rpm2cpio $r | cpio -idm --quiet || exit 1; done \
    && rm *.rpm \
    && test -x usr/lib/opera/${OPERA9_VERSION}/opera \
    && printf '%s\n' '#!/bin/sh' \
       '# Opera 9 from /opt/opera-9, with the libraries it was built against.' \
       'export LD_LIBRARY_PATH="/opt/opera-9/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"' \
       'export OPERA_DIR=/opt/opera-9/usr/share/opera' \
       "export OPERA_BINARYDIR=/opt/opera-9/usr/lib/opera/${OPERA9_VERSION}/" \
       'exec "${OPERA_BINARYDIR}opera" "$@"' \
       > /usr/local/bin/opera \
    && chmod +x /usr/local/bin/opera

ENTRYPOINT ["/usr/bin/env"]
