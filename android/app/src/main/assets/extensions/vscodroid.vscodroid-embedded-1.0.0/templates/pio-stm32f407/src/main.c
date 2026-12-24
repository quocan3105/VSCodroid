#include "stm32f4xx_hal.h"

/* The four LEDs of the Discovery board are on PD12 to PD15. */
#define LEDS (GPIO_PIN_12 | GPIO_PIN_13 | GPIO_PIN_14 | GPIO_PIN_15)

void SysTick_Handler(void) { HAL_IncTick(); }

int main(void)
{
    HAL_Init();
    __HAL_RCC_GPIOD_CLK_ENABLE();
    GPIO_InitTypeDef io = {
        .Pin = LEDS, .Mode = GPIO_MODE_OUTPUT_PP, .Pull = GPIO_NOPULL, .Speed = GPIO_SPEED_FREQ_LOW,
    };
    HAL_GPIO_Init(GPIOD, &io);
    while (1) {
        HAL_GPIO_TogglePin(GPIOD, LEDS);
        HAL_Delay(500);
    }
}
