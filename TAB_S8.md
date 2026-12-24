# VSCodroid cho Galaxy Tab S8

Nhánh `tab-s8`, dựa trên VSCodroid 1.14.2 (commit `102db0ad`, giấy phép MIT). Cập nhật: 24/12/2026.

## Cài lên máy

1. Trên GitHub mở tab **Actions**, chọn lần chạy **Tab S8** mới nhất, tải **VSCodroid-Tab-S8** ở cuối trang (phải đăng nhập GitHub).
2. Giải nén, mở `app-debug.apk`, cho phép cài từ nguồn này.
3. Ứng dụng tên gói là `com.vscodroid.debug`, nên nằm cạnh bản trên Google Play, không đè lên. Hai bản không dùng chung dự án.

Các lần build sau của cùng một nhánh ký cùng một khóa nên cài đè được. GitHub giữ khóa riêng cho từng nhánh: APK của nhánh `tab-s8-device` không cài đè được lên bản của nhánh `tab-s8`, và ngược lại. Khóa nằm trong bộ nhớ đệm của Actions và GitHub xóa nó sau 7 ngày không dùng; khi đó phải gỡ bản cũ, vì vậy nhớ đẩy dự án lên Git trước.

## Claude Code với Opus 5.6

- Opus 5.6 cần Claude Code từ 2.1.354. Open VSX đang có 2.1.358 cho arm64, đúng bản VSCodroid tải về, nên chỉ cần cài hoặc cập nhật extension **Claude Code** rồi đăng nhập.
- Chọn model: gõ `/model` trong khung chat, hoặc chạy `claude --model claude-opus-5-6`.
- Đã thử: chương trình 2.1.358 arm64 chạy được, nhận tên `claude-opus-5-6` và dừng ở bước đăng nhập. Chưa thử khi đã đăng nhập.

## Làm và nạp code cho chip

Cắm mạch vào cổng USB-C (cáp có truyền dữ liệu hoặc đầu OTG), đồng ý khi Android hỏi quyền USB.

1. Mở bảng lệnh (Ctrl+Shift+P), chạy **Embedded: New Project**, chọn mẫu: STM32F407 với PlatformIO và HAL, ESP32 với PlatformIO, hoặc STM32F407 với CMake.
2. Bấm **Build** ở thanh trạng thái. Lần đầu nó hỏi cài trình biên dịch: PlatformIO khoảng 250 MB (cộng khoảng 1 GB cho mỗi nền tảng), Arm GCC và CMake khoảng 1,4 GB.
3. Bấm **Upload** để build, nạp, đọc lại kiểm tra và chạy. **Serial monitor** xem dữ liệu in ra.

| Mạch | Cách nạp |
|------|----------|
| STM32 F0, F1, F2, F3, F4, F7, C0, G0, G4, L4 | ST-LINK/V2, V2-1, V3 qua SWD |
| STM32 không có ST-LINK | USB DFU hoặc UART, giữ BOOT0 mức cao khi reset |
| ESP32, S2, S3, C3, C6 | Cổng USB của mạch: CP210x, CH340, FTDI hoặc USB có sẵn |

**PlatformIO IDE:** chạy **Embedded: Install Compilers** rồi chọn PlatformIO IDE. Extension chính thức không có trong mục Extensions (Open VSX); những bản tìm thấy ở đó do người khác đóng gói lại. Ứng dụng tải bản 3.3.4 từ trang GitHub của PlatformIO. Các nút Build, Upload, Monitor của nó đi qua ứng dụng.

**STM32CubeMX:** tạo dự án trên máy tính, chọn Toolchain là **CMake** hoặc **Makefile**, chép thư mục sang máy tính bảng rồi mở. Các extension STM32Cube của ST không chạy được trên Android: ST chỉ phát hành cho máy tính và không đưa lên Open VSX.

**Không có:** gỡ lỗi bằng breakpoint; nạp STM32 H7, H5, U5, L0, L1, WB qua SWD.

Trong terminal: `droidflash` liệt kê mọi lệnh, `pio` là PlatformIO.

## Bộ nhớ

Đo trên máy chủ x86-64 với code-server 1.150 (cùng phiên bản VS Code), mở một thư mục, bốn tệp JavaScript và một terminal, cộng PSS mọi tiến trình phía máy chủ:

| Cấu hình | MB |
|----------|----|
| Mặc định | 798 (trung bình 3 lần) |
| Sau khi tối ưu | 538 (trung bình 3 lần) |

- TypeScript chạy một tiến trình thay vì ba. Muốn lại như cũ: đặt `js/ts.tsserver.useSyntaxServer` là `auto` và `js/ts.tsserver.automaticTypeAcquisition.enabled` là `true`.
- Heap của máy chủ TypeScript giới hạn 1536 MB trên máy 4 đến 12 GB RAM (trước là 3072 MB).
- Vùng nhớ trẻ của V8 giới hạn 8 MB (trước là 64 MB trở lên) cho máy chủ trình soạn thảo và các luồng của nó.
- Phần nạp chip không tải gì khi dự án mở không phải dự án cho chip.

Con số trên Tab S8 sẽ khác, và chưa tính WebView.

## Đã kiểm tra và chưa kiểm tra

Đã chạy trên GitHub (25/12):

- Build APK với Android SDK thật, và toàn bộ phép thử Kotlin của dự án.
- Trên máy arm64: cài Debian, PlatformIO và Arm GCC như trên máy tính bảng (40 đến 68 giây), rồi biên dịch cả ba mẫu với gói từ kho PlatformIO, nạp vào mạch giả lập, đọc lại khớp từng byte (`node scripts/embedded/build-templates.js`).
- 44 phép thử nạp và monitor trên mạch giả lập (`node scripts/test-embedded.js`). Lõi STM32 được giả lập nên đoạn nạp trong RAM chạy thật. Mạch giả lập được đối chiếu với pyOCD, esptool và stm32loader.

Đã chạy trong VS Code 1.150 trên máy x86-64: tạo dự án, Build, Upload, Monitor bằng nút; và Build, Upload bằng nút của extension PlatformIO 3.3.4 (tự build từ mã nguồn, bỏ phụ thuộc cpptools).

Trên Tab S8 thật: xem `TAB_S8_DEVICE_REPORT.md` khi có.

Chưa thử: nạp vào mạch thật qua cổng USB của máy tính bảng, và Claude Code sau khi đăng nhập.

Lần build PlatformIO đầu tiên của mỗi nền tảng tải khoảng 1 GB và có thể mất 15 phút trở lên vì kho của họ chậm; các lần sau chỉ vài giây.

## Cho phiên làm việc sau

- Cầu nối USB: `android/app/src/main/kotlin/com/vscodroid/usb/`. Kotlin chỉ chuyển byte; mọi hiểu biết về chip nằm ở extension.
- Extension: `android/app/src/main/assets/extensions/vscodroid.vscodroid-embedded-1.0.0/` (`cli.js` là `droidflash` và `pio`, `lib/linux.js` là Debian qua proot).
- Mạch giả lập: `scripts/embedded/simulator.py`. Thử cả đường đi với trình biên dịch thật: `node scripts/embedded/build-templates.js`.
- Bộ nhớ: `server.js` và `platform-fix.js` (vùng nhớ trẻ), `package.json` của extension welcome (TypeScript), `tsServerMemoryCeilingMb` trong `ProcessManager.kt`.
- Quy tắc của dự án gốc: không dùng dấu gạch dài, chuỗi giao diện cần đủ 13 ngôn ngữ, chạy các `scripts/check-*.py` trước khi đẩy.
- Việc nên làm trước: cài APK, cắm một ST-LINK và một ESP32, chạy `droidflash list`.
