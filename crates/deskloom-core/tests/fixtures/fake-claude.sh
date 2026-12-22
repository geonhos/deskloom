#!/bin/sh
# Stands in for the Claude CLI. A test links to it as `claude` in a temporary folder, where
# `status.sh` answers `auth status` and `print.sh` answers everything else. The tests write no
# program themselves, because Linux refuses to run one that another thread is still writing.
folder=${0%/*}
if [ "$5 $6" = "auth status" ]; then . "$folder/status.sh"; else . "$folder/print.sh"; fi
