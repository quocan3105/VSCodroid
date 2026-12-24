# Báo cáo thử trên Galaxy Tab S8

Thử đêm 25/12/2026 trên Galaxy Tab S8 (SM-X700, Android 16) cắm cáp vào laptop, gói `com.vscodroid.debug`. Chỉ ghi điều đã thấy trên máy. Mục nào chưa thử thì ghi là chưa thử.

> Bản nháp, còn đang thử tiếp.

## Tóm tắt

Ứng dụng mở được, không sập, và build được cả ba mẫu ngay trên máy tính bảng. Claude Code và PlatformIO IDE đều cài và mở được. Chưa nạp code vào mạch thật nào.

## Điều chạy được

| Việc | Kết quả |
|------|---------|
| Cài đặt lần đầu | 9,1 giây, không cần thao tác gì |
| Mở lại ứng dụng tới khi dùng được | 5,7 giây |
| Terminal | bash, Node 24.24.0, Python 3.14.11, git 2.98.0 |
| `droidflash list` khi chưa cắm mạch | "Nothing is plugged in." |
| `droidflash linux install platformio stm32` | 2 phút 14 giây (Arm GCC 14.2.1), Debian chiếm khoảng 1,6 GB |

### Build ba mẫu

| Mẫu | Lần đầu | Lần hai | Firmware |
|-----|---------|---------|----------|
| STM32F407 (PlatformIO) | 132 giây, gồm cả tải GCC 9.3.1 và HAL | 5 giây | 1.584 byte |
| STM32F407 (CMake) | khoảng 3 giây | chưa đo riêng | chưa ghi |
| ESP32 (PlatformIO) | 408 giây, gồm cả tải | 8 giây | 291.728 byte |

Build lại STM32F407 từ đầu, khi đã có sẵn trình biên dịch: 16 giây.

![Build STM32F407](docs/screenshots/tab-s8/stm32-build.jpg)

![Build ESP32](docs/screenshots/tab-s8/esp32-build.jpg)
