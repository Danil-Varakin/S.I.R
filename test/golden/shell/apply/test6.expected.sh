#!/bin/sh
# [WORDS] рукописный шаблон держится за done без for и идёт за fi — блоки слов (этап 9) его не меняют
setup
if [ -n "$x" ]; then
  run a
  run b
fi
for f in *.so; do
  link "$f"
done
echo looped
case "$1" in
  start) go ;;
esac
cleanup
