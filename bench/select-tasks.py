#!/usr/bin/env python3
"""Freeze the benchmark task list from the SWE-PolyBench Verified CSV.

The CSV is the source of truth for the repository, base commit, issue text,
test patch, and F2P/P2P test names. This script copies the test patch into
bench/private/ (grader-only; never written into an agent workspace) and writes
bench/tasks.json without the solution patch.
"""
import ast
import csv
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV = os.path.join(ROOT, 'bench', 'data', 'polybench_verified.csv')
OUT = os.path.join(ROOT, 'bench', 'tasks.json')
PRIVATE = os.path.join(ROOT, 'bench', 'private')

PRIMARY = [
    'google__gson-2337',
    'google__gson-2475',
    'mrdoob__three.js-14836',
    'sveltejs__svelte-464',
]
HOLDOUT = [
    'google__gson-2134',
    'google__gson-2071',
    'sveltejs__svelte-477',
    'sveltejs__svelte-630',
]


def parse_list(text):
    try:
        value = ast.literal_eval(text or '[]')
        return [str(x) for x in value]
    except (ValueError, SyntaxError):
        return []


def main():
    csv.field_size_limit(sys.maxsize)
    with open(CSV, newline='', encoding='utf-8') as f:
        rows = {r['instance_id']: r for r in csv.DictReader(f)}

    os.makedirs(PRIVATE, exist_ok=True)
    tasks = []
    for group, ids in (('primary', PRIMARY), ('holdout', HOLDOUT)):
        for instance_id in ids:
            row = rows.get(instance_id)
            if not row:
                raise SystemExit('missing task in CSV: ' + instance_id)
            f2p = parse_list(row['F2P'])
            p2p = parse_list(row['P2P'])
            test_patch = row['test_patch']
            solution_patch = row['patch']
            test_command = row['test_command']
            test_args = []
            if '--reporter json' in test_command:
                # Same Mocha suite, TAP is easier to score while preserving
                # every test name and pass/fail status.
                test_args = ['--', '--reporter', 'tap', '--exit']
            with open(os.path.join(PRIVATE, instance_id + '.test.patch'), 'w', encoding='utf-8') as f:
                f.write(test_patch)
            with open(os.path.join(PRIVATE, instance_id + '.solution.patch'), 'w', encoding='utf-8') as f:
                f.write(solution_patch)
            tasks.append({
                'id': instance_id,
                'group': group,
                'language': row['language'],
                'repo': row['repo'],
                'baseCommit': row['base_commit'],
                'problemStatement': row['problem_statement'],
                'datasetTestCommand': test_command,
                'testArgs': test_args,
                'f2p': f2p,
                'p2p': p2p,
                'testPatch': instance_id + '.test.patch',
                'solutionPatch': instance_id + '.solution.patch',
            })

    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump({
            'version': 1,
            'dataset': 'AmazonScience/SWE-PolyBench_Verified',
            'datasetRevision': 'b3fca77b637379f0c01ad86d18753a7ac1998b53',
            'primary': PRIMARY,
            'holdout': HOLDOUT,
            'tasks': tasks,
        }, f, ensure_ascii=False, indent=2)
        f.write('\n')
    print('wrote', OUT, 'with', len(tasks), 'tasks')


if __name__ == '__main__':
    main()
