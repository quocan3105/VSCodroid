# VSCodroid cho Galaxy Tab S8

Nhánh `tab-s8`, dựa trên VSCodroid 1.14.2 (commit `102db0ad`, giấy phép MIT). Cập nhật: 25/12/2026. Kết quả trên máy thật: `TAB_S8_DEVICE_REPORT.md`.

## Cài lên máy

1. Trên GitHub mở tab **Actions**, chọn lần chạy **Tab S8** mới nhất, tải **VSCodroid-Tab-S8-optimised** ở cuối trang (phải đăng nhập GitHub).
2. Giải nén, mở `app-release.apk`, cho phép cài từ nguồn này. Bản này và **VSCodroid-Tab-S8** (`app-debug.apk`) cùng tên gói và cùng khóa nên cài đè lên nhau được, dự án còn nguyên. Bản debug chỉ cần khi muốn soi bên trong bằng `adb run-as`.
3. Ứng dụng tên gói là `com.vscodroid.debug`, nên nằm cạnh bản trên Google Play, không đè lên. Hai bản không dùng chung dự án.

Các lần build sau của cùng một nhánh ký cùng một khóa nên cài đè được. GitHub giữ khóa riêng cho từng nhánh: APK của nhánh `tab-s8-device` không cài đè được lên bản của nhánh `tab-s8`, và ngược lại. Khóa nằm trong bộ nhớ đệm của Actions và GitHub xóa nó sau 7 ngày không dùng; khi đó phải gỡ bản cũ, vì vậy nhớ đẩy dự án lên Git trước.

## Claude Code với Opus 5.6

- Opus 5.6 cần Claude Code từ 2.1.354. Open VSX đang có 2.1.358 cho arm64, đúng bản VSCodroid tải về, nên chỉ cần cài hoặc cập nhật extension **Claude Code** rồi đăng nhập.
- Chọn model: gõ `/model` trong khung chat, hoặc chạy `claude --model claude-opus-5-6`.
- Đã thử: chương trình 2.1.358 arm64 chạy được, nhận tên `claude-opus-5-6` và dừng ở bước đăng nhập. Chưa thử khi đã đăng nhập.

## Làm và nạp code cho chip

Cắm mạch vào cổng USB-C (cáp có truyền dữ liệu hoặc đầu OTG), đồng ý khi Android hỏi quyền USB.

1. Mở bảng lệnh (Ctrl+Shift+P), chạy **Embedded: New Project**, chọn mẫu: STM32F407 với PlatformIO và HAL, ESP32 với PlatformIO, hoặc STM32F407 với CMake.
2. Bấm **Build** ở thanh trạng thái. Lần đầu nó hỏi cài trình biên dịch: PlatformIO khoảng 250 MB (cộng khoảng 1 GB cho mỗi nền tảng, ESP32 khoảng 2,2 GB), Arm GCC và CMake khoảng 1,4 GB.
3. Bấm **Upload** để build, nạp, đọc lại kiểm tra và chạy. **Serial monitor** xem dữ liệu in ra.

Để ứng dụng hiện trên màn hình (toàn màn hình hoặc chia đôi) khi build: bị che thì cùng một bản build lâu gấp gần bốn lần. Gợi ý code mở bằng Ctrl+I, vì Android giữ Ctrl+Space.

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

Trên Tab S8 thật (SM-X700, 8 GB RAM), cộng PSS mọi tiến trình của ứng dụng kể cả WebView, bản `3eace5f5`:

| Lúc đo | MB |
|--------|----|
| Vừa mở, có dự án STM32 | 877 |
| Đang build STM32 | 942 |
| Đang build ESP32, khung Claude Code mở cạnh bên | 1.160 |
| Để yên 10 phút | 825 |

Lúc build máy còn trống ít nhất 1.543 MB. Tắt hai extension Claude Code và PlatformIO IDE khi không dùng thì bớt khoảng 150 đến 170 MB. Chưa đo bản gốc trên máy này, nên không biết trên Tab S8 đã giảm được bao nhiêu so với trước khi tối ưu.

## Dung lượng

`scripts/slim-assets.py` và `scripts/slim-icu.py` chạy trong lúc build của nhánh này (`VSCODROID_SLIM=1`). Đo trên Tab S8 trưa 25/12 với bản của lượt `51735423976`: APK từ 194,4 xuống **113,2 MB**. Bản debug của cùng mã nặng 143,4 MB.

| Bỏ gì | APK bớt (MB, tính trên bản 1.14.2) | Mất gì |
|-------|--------------|--------|
| Hai ảnh động nền khung chat | 19,3 | Nền `koi-light`, `koi-dark` thành ảnh tĩnh |
| Dữ liệu ngôn ngữ của Node, giữ tiếng Anh và tiếng Việt | 10,4 | `Intl` trong extension dùng mẫu chung cho tiếng khác; tách từ tiếng Trung, Nhật, Thái |
| 13 bản dịch giao diện | 6,5 | Không có tiếng Việt trong số đó, giao diện vẫn là tiếng Anh |
| Tailwind CSS IntelliSense | 1,8 | Cài lại từ Open VSX nếu cần |
| Bản ripgrep thứ hai | 2,0 | Không mất gì, ứng dụng dùng bản còn lại |
| Giọng đọc mẫu của Copilot | 1,8 | Nghe thử giọng |
| Source map, khai báo kiểu, bản cho trình duyệt, `get-pip.py` | 5,0 | Không mất gì khi dùng |

Trên máy, phần nặng nhất không phải ứng dụng: sáng 25/12 VSCodroid chiếm 14,5 GB, trong đó PlatformIO 10,9 GB (gói biên dịch 8,4 GB, file nén đã giải 2,1 GB). Từ bản này, build xong thì file nén đã giải tự xóa: trên máy còn 1 MB trong 1.967 MB, dữ liệu ứng dụng từ 16,5 xuống 14,5 GB (trưa đó đã cài thêm gói Arduino cho AVR, STM32 và ESP32). Muốn bỏ bớt trình biên dịch: cài tiện ích TabCode rồi chạy lệnh **Arduino: Giải phóng dung lượng**, nó tính cả gói của PlatformIO; gói nào dự án cần thì PlatformIO tự tải lại.

Phần dữ liệu ngôn ngữ đã so với bản đầy đủ trong ICU 79 thật: ngày giờ, số, tiền, sắp xếp, bảng mã ở tiếng Anh và tiếng Việt giống hệt.

Thư viện bị cắt phải còn bảng section: bộ nạp của Android từ chối file thiếu bảng này dù `dlopen` của Linux vẫn nhận. Các bản tối ưu của lượt `51726461181`, `51731025066` và `51731130369` có lỗi đó và **không khởi động được**, đừng cài. `slim-icu.py` giờ tự kiểm và dừng build.

## Đã kiểm tra và chưa kiểm tra

Đã chạy trên GitHub (25/12):

- Build APK với Android SDK thật, và toàn bộ phép thử Kotlin của dự án.
- Trên máy arm64: cài Debian, PlatformIO và Arm GCC như trên máy tính bảng (40 đến 68 giây), rồi biên dịch cả ba mẫu với gói từ kho PlatformIO, nạp vào mạch giả lập, đọc lại khớp từng byte (`node scripts/embedded/build-templates.js`).
- 57 phép thử nạp và monitor trên mạch giả lập (`node scripts/test-embedded.js`). Lõi STM32 được giả lập nên đoạn nạp trong RAM chạy thật. Mạch giả lập được đối chiếu với pyOCD, esptool và stm32loader.

Đã chạy trong VS Code 1.150 trên máy x86-64: tạo dự án, Build, Upload, Monitor bằng nút; và Build, Upload bằng nút của extension PlatformIO 3.3.4 (tự build từ mã nguồn, bỏ phụ thuộc cpptools).

Trên Tab S8 thật (đêm 25/12): cài và mở ứng dụng, cài trình biên dịch, build cả ba mẫu, mở Claude Code và PlatformIO IDE. Build lại từ đầu mất 14 giây với STM32F407 và 31 giây với ESP32. Chi tiết và 21 chỗ đã sửa: `TAB_S8_DEVICE_REPORT.md`. Trưa 25/12 cài đè bản đã cắt: dự án và cấu hình còn nguyên (449 file, chỉ `~/.npmrc` ứng dụng tự ghi lại), ngày giờ và tiền Việt, tìm kiếm, Python, PlatformIO, Claude Code đều chạy.

Chưa thử: nạp vào mạch thật qua cổng USB của máy tính bảng, Claude Code sau khi đăng nhập và bàn phím ảo.

Lần build PlatformIO đầu tiên của mỗi nền tảng tải từ 1 đến 2 GB. Trên Tab S8 lần đầu mất hơn 2 phút với STM32 và gần 7 phút với ESP32; kho của họ có lúc chậm hơn nhiều. Các lần sau chỉ vài giây.

## Cho phiên làm việc sau

- Cầu nối USB: `android/app/src/main/kotlin/com/vscodroid/usb/`. Kotlin chỉ chuyển byte; mọi hiểu biết về chip nằm ở extension.
- Extension: `android/app/src/main/assets/extensions/vscodroid.vscodroid-embedded-1.0.0/` (`cli.js` là `droidflash` và `pio`, `lib/linux.js` là Debian qua proot).
- Tăng tốc biên dịch: `scripts/include-cache.c`, thư viện nạp trước vào `cc1` trong Debian để không hỏi `proot` từng header.
- Mạch giả lập: `scripts/embedded/simulator.py`. Thử cả đường đi với trình biên dịch thật: `node scripts/embedded/build-templates.js`.
- Bộ nhớ: `server.js` và `platform-fix.js` (vùng nhớ trẻ), `package.json` của extension welcome (TypeScript), `tsServerMemoryCeilingMb` trong `ProcessManager.kt`.
- Quy tắc của dự án gốc: không dùng dấu gạch dài, chuỗi giao diện cần đủ 13 ngôn ngữ, chạy các `scripts/check-*.py` trước khi đẩy.
- Việc nên làm trước: cắm một ST-LINK và một ESP32 vào máy tính bảng, chạy `droidflash list`, rồi bấm Upload.
