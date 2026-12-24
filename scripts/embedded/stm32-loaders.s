@ The three routines that write STM32 flash from inside the chip.
@
@ Run from RAM by lib/stm32.js of the bundled embedded extension. Thumb-1 only, so the
@ one encoding runs on every core from the M0 up. The bytes in lib/stm32-loaders.js come
@ from this file:
@
@   scripts/embedded/build-loaders.sh
@
@ In:  r0 source, r1 destination, r2 count of units, r3 address of FLASH_SR,
@      r4 busy bits, r5 error bits
@ Out: r2 the units not written: zero, unless an error bit came up
    .syntax unified
    .cpu cortex-m0
    .thumb

    .macro wait_ready
1:  ldr   r7, [r3]
    tst   r7, r4
    bne   1b
    tst   r7, r5
    bne   9f
    .endm

    .macro next size
    adds  r0, #\size
    adds  r1, #\size
    subs  r2, #1
    .endm

    .section .halfword, "ax"
halfword:
    cmp   r2, #0
    beq   9f
    ldrh  r6, [r0]
    strh  r6, [r1]
    dsb
    wait_ready
    next  2
    b     halfword
9:  bkpt  #0

    .section .word, "ax"
word:
    cmp   r2, #0
    beq   9f
    ldr   r6, [r0]
    str   r6, [r1]
    dsb
    wait_ready
    next  4
    b     word
9:  bkpt  #0

    .section .doubleword, "ax"
doubleword:
    cmp   r2, #0
    beq   9f
    ldr   r6, [r0]
    str   r6, [r1]
    isb
    ldr   r6, [r0, #4]
    str   r6, [r1, #4]
    dsb
    wait_ready
    next  8
    b     doubleword
9:  bkpt  #0
