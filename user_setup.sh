#!/bin/bash
set -e

# 1. Create the 'benchmark' user and /home/benchmark if it doesn't exist
if ! id "benchmark" &>/dev/null; then
  sudo useradd -m -s /bin/bash benchmark
  echo "Created user: benchmark"
fi

# 2. Add your current SSH user ($USER) to the 'benchmark' group
sudo usermod -aG benchmark "$USER"

# 3. Grant group read/write/execute + setgid (2775) on /home/benchmark
#    This ensures files you scp as $USER inherit the 'benchmark' group and permissions
sudo chown -R benchmark:benchmark /home/benchmark
sudo chmod 2775 /home/benchmark

echo "Done! Log out and log back in (or run 'newgrp benchmark') so group membership takes effect."
