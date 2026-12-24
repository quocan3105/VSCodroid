/* What runs before main: memory is made ready, the FPU is switched on. */
#include <stdint.h>

extern uint32_t _estack, _sidata, _sdata, _edata, _sbss, _ebss;
int main(void);

void Default_Handler(void) { while (1) { } }
void Reset_Handler(void);
#define WEAK __attribute__((weak, alias("Default_Handler")))
void NMI_Handler(void) WEAK;
void HardFault_Handler(void) WEAK;
void MemManage_Handler(void) WEAK;
void BusFault_Handler(void) WEAK;
void UsageFault_Handler(void) WEAK;
void SVC_Handler(void) WEAK;
void DebugMon_Handler(void) WEAK;
void PendSV_Handler(void) WEAK;
void SysTick_Handler(void) WEAK;

/* The chip's own interrupts follow at index 16. Add a handler at 16 + its number when you use one. */
__attribute__((section(".vectors"), used)) void (*const vectors[16 + 82])(void) = {
    [0] = (void (*)(void))&_estack, [1] = Reset_Handler,
    [2] = NMI_Handler, [3] = HardFault_Handler, [4] = MemManage_Handler, [5] = BusFault_Handler,
    [6] = UsageFault_Handler, [11] = SVC_Handler, [12] = DebugMon_Handler, [14] = PendSV_Handler,
    [15] = SysTick_Handler, [16 ... 97] = Default_Handler,
};

void Reset_Handler(void)
{
    for (uint32_t *from = &_sidata, *to = &_sdata; to < &_edata;) *to++ = *from++;
    for (uint32_t *to = &_sbss; to < &_ebss;) *to++ = 0;
    *(volatile uint32_t *)0xE000ED88 |= 0xFu << 20; /* CPACR: full access to the FPU */
    __asm volatile("dsb\n isb");
    main();
    while (1) { }
}
