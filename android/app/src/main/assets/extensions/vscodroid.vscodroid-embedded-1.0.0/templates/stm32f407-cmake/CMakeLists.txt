cmake_minimum_required(VERSION 3.22)

# The compiler for the chip, named before the project so CMake does not test it on Android.
set(CMAKE_SYSTEM_NAME Generic)
set(CMAKE_SYSTEM_PROCESSOR arm)
set(CMAKE_C_COMPILER arm-none-eabi-gcc)
set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE RelWithDebInfo)
endif()

project(firmware C)

set(CPU -mcpu=cortex-m4 -mthumb -mfpu=fpv4-sp-d16 -mfloat-abi=hard)
add_executable(firmware.elf main.c startup.c)
target_compile_options(firmware.elf PRIVATE ${CPU} -Wall -Wextra -ffunction-sections -fdata-sections)
target_link_options(firmware.elf PRIVATE ${CPU} -T${CMAKE_SOURCE_DIR}/stm32f407vg.ld
  --specs=nano.specs --specs=nosys.specs -nostartfiles -Wl,--gc-sections -Wl,--no-warn-rwx-segments -Wl,--print-memory-usage)
set_target_properties(firmware.elf PROPERTIES LINK_DEPENDS ${CMAKE_SOURCE_DIR}/stm32f407vg.ld)
add_custom_command(TARGET firmware.elf POST_BUILD COMMAND ${CMAKE_OBJCOPY} -O binary firmware.elf firmware.bin)
