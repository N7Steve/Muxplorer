#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8

AWU_REV="${JD_AWU_REV:-4853}"
JD_REV="${JD_SVN_REV:-54208}"

mkdir -p /build/jd/trunk/ressourcen/tools
cd /build/jd

svn export -q -r "$AWU_REV" svn://svn.appwork.org/utils AppWorkUtils &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/browser JDBrowser &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/MyJDownloaderClient MyJDownloaderClient &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/trunk/src trunk/src &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/trunk/themes trunk/themes &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/trunk/translations trunk/translations &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/trunk/build trunk/build &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/trunk/ressourcen/libs trunk/ressourcen/libs &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/trunk/ressourcen/libs_ext trunk/ressourcen/libs_ext &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/trunk/ressourcen/licenses trunk/ressourcen/licenses &
svn export -q -r "$JD_REV" svn://svn.jdownloader.org/jdownloader/trunk/ressourcen/jd trunk/ressourcen/jd &
wait

# Use matching JNA & ASM libraries from AppWorkUtils/dev_libs and drop non-amd64-linux native archive jars.
cp -f AppWorkUtils/dev_libs/jna.jar trunk/ressourcen/libs/jna.jar
cp -f AppWorkUtils/dev_libs/jna-platform.jar trunk/ressourcen/libs/jna_platform.jar
cp -f AppWorkUtils/dev_libs/asm.jar AppWorkUtils/libs/asm.jar
rm -f trunk/ressourcen/libs/sevenzipjbindingBsd*.jar \
      trunk/ressourcen/libs/sevenzipjbindingMac*.jar \
      trunk/ressourcen/libs/sevenzipjbindingWin*.jar \
      trunk/ressourcen/libs/sevenzipjbindingRiscv*.jar \
      trunk/ressourcen/libs/sevenzipjbindingLinuxArm*.jar \
      trunk/ressourcen/libs/sevenzipjbindingLinuxPPC*.jar \
      trunk/ressourcen/libs/laf/flatlaf-sources.jar

python3 /build/jdownloader-patch.py

cd /build/jd/trunk
cp build/newBuild/build_standalone.xml ./build_standalone.xml
ant -q -f build_standalone.xml -Ddebug=false standalone

mkdir -p /install/app/jdownloader /licenses/jdownloader
cp -a standalone/dist/. /install/app/jdownloader/
cp -a standalone/dist/licenses/. /licenses/jdownloader/
