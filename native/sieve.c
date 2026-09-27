/*
 * Segmented sieve of Eratosthenes, targeting wasm32-wasi.
 *
 * Build:  npm run wasm      (requires wasi-sdk; see native/README.md)
 * Output: public/wasm/sieve.wasm
 *
 * This is a plain freestanding C program. It reads an upper bound from argv,
 * counts the primes below it, and prints to stdout. Nothing about it is
 * WebAssembly-specific — the same file compiles and runs natively with
 * `cc sieve.c -o sieve`, which is the point: the browser is just another
 * target, and the WASI shim in src/client/demos/wasi.ts is the libc it links
 * against at runtime.
 *
 * Segmented rather than a flat bit array so the working set stays in cache.
 * For n = 2,000,000 the difference is small; the structure is there because
 * the flat version stops being viable a couple of orders of magnitude up, and
 * a demo that falls over when you raise the argument is not much of a demo.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SEGMENT_BYTES (1 << 16)
#define MAX_N 200000000L

static long count_primes(long n) {
    if (n < 2) return 0;

    /* Primes up to sqrt(n), found with an ordinary sieve. */
    long limit = 1;
    while ((limit + 1) * (limit + 1) <= n) limit++;

    char *base = calloc((size_t)limit + 1, 1);
    long *primes = malloc(sizeof(long) * (size_t)(limit + 1));
    if (!base || !primes) {
        fprintf(stderr, "out of memory\n");
        exit(1);
    }

    long prime_count = 0;
    for (long i = 2; i <= limit; i++) {
        if (base[i]) continue;
        primes[prime_count++] = i;
        for (long j = i * i; j <= limit; j += i) base[j] = 1;
    }

    char *segment = malloc(SEGMENT_BYTES);
    if (!segment) {
        fprintf(stderr, "out of memory\n");
        exit(1);
    }

    long total = 0;
    for (long low = 2; low <= n; low += SEGMENT_BYTES) {
        long high = low + SEGMENT_BYTES - 1;
        if (high > n) high = n;
        memset(segment, 0, SEGMENT_BYTES);

        for (long k = 0; k < prime_count; k++) {
            long p = primes[k];
            if (p * p > high) break;

            /* First multiple of p at or above `low`, never below p squared. */
            long start = (low + p - 1) / p * p;
            if (start < p * p) start = p * p;

            for (long j = start; j <= high; j += p) segment[j - low] = 1;
        }

        for (long j = low; j <= high; j++) {
            if (!segment[j - low]) total++;
        }
    }

    free(segment);
    free(primes);
    free(base);
    return total;
}

int main(int argc, char **argv) {
    long n = argc > 1 ? atol(argv[1]) : 1000000;

    if (n < 0 || n > MAX_N) {
        fprintf(stderr, "n must be between 0 and %ld\n", MAX_N);
        return 1;
    }

    printf("counting primes below %ld\n", n);
    printf("pi(%ld) = %ld\n", n, count_primes(n));
    return 0;
}
