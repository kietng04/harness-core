#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p data
url="https://huggingface.co/datasets/AmazonScience/SWE-PolyBench_Verified/resolve/main/test.csv"
if [ ! -f data/polybench_verified.csv ]; then
  echo "downloading SWE-PolyBench Verified CSV..."
  curl -fL --retry 3 -o data/polybench_verified.csv "$url"
fi
ls -lh data/polybench_verified.csv
