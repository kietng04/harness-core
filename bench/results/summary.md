## baseline · 3/4 pass · model=opencode-go/deepseek-v4.1-flash

| task | language | result | turns | time | prompt bytes | verifier reason |
|---|---|---|---:|---:|---:|---|
| google__gson-2337 | Java | pass | 13 | 132s | 28119 |  |
| google__gson-2475 | Java | pass | 10 | 155s | 33436 |  |
| mrdoob__three.js-14836 | JavaScript | pass | 11 | 214s | 22715 |  |
| sveltejs__svelte-464 | JavaScript | fail | 13 | 290s | 54803 | tests_failed |

Totals: turns=47 · prompt=139073B · saved=171543B

## candidate3 · 3/4 pass · model=opencode-go/deepseek-v4.1-flash

| task | language | result | turns | time | prompt bytes | verifier reason |
|---|---|---|---:|---:|---:|---|
| google__gson-2337 | Java | pass | 6 | 109s | 37601 |  |
| google__gson-2475 | Java | pass | 5 | 72s | 27376 |  |
| mrdoob__three.js-14836 | JavaScript | pass | 5 | 84s | 14882 |  |
| sveltejs__svelte-464 | JavaScript | fail | 13 | 224s | 45914 | tests_failed |

Totals: turns=29 · prompt=125773B · saved=146882B

## holdout-candidate3 · 2/4 pass · model=opencode-go/deepseek-v4.1-flash

| task | language | result | turns | time | prompt bytes | verifier reason |
|---|---|---|---:|---:|---:|---|
| google__gson-2134 | Java | pass | 9 | 77s | 43378 |  |
| google__gson-2071 | Java | pass | 10 | 69s | 43824 |  |
| sveltejs__svelte-477 | JavaScript | fail | 12 | 150s | 21687 | tests_failed |
| sveltejs__svelte-630 | JavaScript | fail | 13 | 143s | 33304 | tests_failed |

Totals: turns=44 · prompt=142193B · saved=218255B
