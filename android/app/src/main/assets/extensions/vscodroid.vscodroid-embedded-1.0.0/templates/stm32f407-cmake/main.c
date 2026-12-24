/* Blinks the LEDs of an STM32F4 Discovery (PD12 to PD15) and prints on USART2 (PA2). */
#include <stdint.h>

#define REG(address) (*(volatile uint32_t *)(address))
#define RCC_AHB1ENR  REG(0x40023830)
#define RCC_APB1ENR  REG(0x40023840)
#define GPIOA_MODER  REG(0x40020000)
#define GPIOA_AFRL   REG(0x40020020)
#define GPIOD_MODER  REG(0x40020C00)
#define GPIOD_ODR    REG(0x40020C14)
#define USART2_SR    REG(0x40004400)
#define USART2_DR    REG(0x40004404)
#define USART2_BRR   REG(0x40004408)
#define USART2_CR1   REG(0x4000440C)
#define SYST_CSR     REG(0xE000E010)
#define SYST_RVR     REG(0xE000E014)
#define SYST_CVR     REG(0xE000E018)

#define HZ 16000000u /* the internal oscillator, which runs after a reset */

static volatile uint32_t ms;

void SysTick_Handler(void) { ms++; }

static void wait(uint32_t time) { for (uint32_t start = ms; ms - start < time;) __asm volatile("wfi"); }

static void print(const char *text)
{
    while (*text) {
        while (!(USART2_SR & (1u << 7))) { }
        USART2_DR = (uint8_t)*text++;
    }
}

int main(void)
{
    RCC_AHB1ENR |= (1u << 0) | (1u << 3); /* GPIOA, GPIOD */
    RCC_APB1ENR |= 1u << 17;              /* USART2 */
    (void)RCC_APB1ENR;
    GPIOD_MODER = (GPIOD_MODER & ~(0xFFu << 24)) | (0x55u << 24);
    GPIOA_MODER = (GPIOA_MODER & ~(3u << 4)) | (2u << 4);
    GPIOA_AFRL = (GPIOA_AFRL & ~(15u << 8)) | (7u << 8);
    USART2_BRR = HZ / 115200;
    USART2_CR1 = (1u << 13) | (1u << 3);
    SYST_RVR = HZ / 1000 - 1;
    SYST_CVR = 0;
    SYST_CSR = 7;

    print("Hello from the STM32F407\r\n");
    while (1) {
        GPIOD_ODR ^= 0xFu << 12;
        print("blink\r\n");
        wait(500);
    }
}
