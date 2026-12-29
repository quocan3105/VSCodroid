# Báo cáo thử trên Galaxy Tab S8

Phần lớn được thử đêm 25/12/2026 trên Galaxy Tab S8 (SM-X700, Android 16, 8 GB RAM) cắm cáp vào laptop, gói `com.vscodroid.debug`. Chỉ ghi điều đã thấy trên máy. Mục nào chưa thử thì ghi là chưa thử.

## Tóm tắt

- Ứng dụng mở được, không tự sập lần nào, và build được cả ba mẫu STM32F407 và ESP32 ngay trên máy tính bảng.
- Claude Code 2.1.358 và PlatformIO IDE 3.3.4 cài và mở được. Claude Code dừng ở màn hình đăng nhập.
- Đã sửa 21 lỗi hoặc chỗ bất tiện, liệt kê ở dưới kèm commit.
- Build ESP32 từ đầu giảm từ 83 giây xuống 31 giây.
- **Chưa nạp code vào mạch thật nào.** Đây là phần lớn nhất còn phải thử.

## Cập nhật chiều 25/12: OpenCode, giữ máy thức, quay lại sau lúc rời ứng dụng

Thử trên APK tối ưu của nhánh `tab-s8`, commit `ee6ad98b`, cài đè lúc 16h36. Dự án thử là một thư mục nhỏ của tôi, không phải dự án của bạn.

| Việc | Kết quả |
|------|---------|
| OpenCode Panel 2.1.4 với opencode 2.6.7 | mở được, chat ở thanh bên như Claude Code |
| Danh sách model | chỉ có `deepseek-v4.1-flash-free` và `hy4-flash-free`. Từ 29/12/2026, theo yêu cầu của người dùng, bật đủ 9 model miễn phí: panel hiện đúng 9, cả 9 trả lời một câu hỏi ngắn trong 2 đến 8 giây, chi phí 0 |
| Giao sửa một hàm C rồi chạy `git diff --stat` | sửa đúng, hiện Keep và Undo trong tệp, hỏi phép trước từng lệnh. Chi phí mỗi lượt gọi là 0 |
| RAM của opencode | 237 đến 258 MB (PSS), máy còn trống 2,0 GB |
| Rời ứng dụng 5 phút 50 giây khi agent đang chạy một lệnh 6 phút | trang được giữ, lệnh chạy đủ, agent làm tiếp và ghi xong tệp. Trước đây trang bị tải lại và agent bị ngắt |
| Tắt đột ngột máy chủ của trình soạn thảo | tự mở lại, opencode cũ bị tắt, cuộc trò chuyện còn nguyên |
| Giữ máy thức khi agent làm việc | hệ thống ghi nhận từ lúc opencode khởi động |
| Cho máy ngủ lại sau 10 phút | hỏng ở bản này, đã sửa ở bản đang cài (xem dưới) |

Ở bản đó, panel opencode để yên vẫn giữ máy thức. Nguyên nhân là opencode lúc rảnh vẫn dùng CPU để dọn bộ nhớ, tới 32 nhịp mỗi 10 giây, trong khi ngưỡng là 20. Claude Code để rảnh 10 phút không vượt quá 15 nên không bị.

- **Lần sửa thứ nhất** (`8e3c96a9`, cài lúc 18h20): ngưỡng riêng 50 cho opencode. Máy được phép ngủ lại, nhưng thỉnh thoảng opencode tự làm một việc nền tốn 65 nhịp và máy bị giữ thêm 10 phút. Trong 35 phút để yên có một lần như vậy.
- **Lần sửa thứ hai** (`52d330c4`, cài lúc 20h18, **bản đang ở trên máy**): một câu hỏi ngắn chỉ tốn 44 đến 98 nhịp, nên không ngưỡng nào tách được nó khỏi việc nền. Giờ một đợt lẻ chỉ giữ máy 2 phút; làm việc kéo dài hoặc có chạy lệnh thì vẫn đủ 10 phút.

Đo lại trên bản đang cài:

| Việc | Máy được giữ thức |
|------|-------------------|
| Hỏi opencode một câu ngắn | 2 phút 5 giây rồi nhả |
| Giao việc có chạy một lệnh 25 giây | nhả sau khi lệnh xong khoảng 10 phút |
| Để panel yên 30 phút | không lần nào |

Vừa mở panel thì máy được giữ thức khoảng 10 phút vì opencode khởi động. Tệp thử của tôi đã xóa; dự án `pio-stm32f407` được mở lại như cũ.

Chưa thử: tắt màn hình thật khi agent đang làm việc, và mức CPU lúc rảnh của Antigravity.

## Việc bạn phải tự làm

1. **Cắm mạch và bấm Upload.** Đồng ý khi Android hỏi quyền USB. Thử cả ST-LINK với STM32 và cổng USB của ESP32, rồi mở Serial monitor.
2. **Đăng nhập Claude Code** và chọn có tin thư mục dự án hay không. Tôi không trả lời thay câu hỏi này.
3. **Trả lời hộp hỏi quyền thông báo.** Nó hiện mỗi lần mở lại ứng dụng vì tôi chỉ đóng bằng nút Back.
4. **Để ứng dụng hiện trên màn hình khi build** (toàn màn hình hoặc chia đôi). Khi bị ứng dụng khác che, cùng một bản build lâu gấp gần bốn lần.
5. Nếu cần chỗ trống: các lần thử của tôi để lại bộ biên dịch cho ESP32-C3, ESP-IDF và STM32 Arduino. Lớn nhất là `toolchain-riscv32-esp` (3 GB), `framework-arduinoststm32` (692 MB) và `framework-espidf` (558 MB), trong `~/.platformio/packages`. Xóa thư mục nào thì lần build cần tới nó sẽ tải lại.

## Điều chạy được

| Việc | Kết quả |
|------|---------|
| Cài đặt lần đầu | 9,1 giây, không cần thao tác gì |
| Mở lại ứng dụng tới khi dùng được | 5,6 giây |
| Cài đè APK mới của `tab-s8` | 9 giây, dự án giữ nguyên từng byte |
| Terminal | bash, Node 24.24.0, Python 3.14.11, git 2.98.0 |
| `droidflash list` khi chưa cắm mạch | "Nothing is plugged in." |
| `droidflash linux install platformio stm32` | 2 phút 14 giây (Arm GCC 14.2.1), Debian chiếm khoảng 1,6 GB |
| Mạng | `git clone`, `npm install express`, `pip install requests` đều xong trong 4 giây |
| Bộ công cụ C/C++ của ứng dụng | cài 13 giây; `clangd` gợi ý code và không báo lỗi giả ở năm loại dự án |
| Ứng dụng bị hệ thống tắt (tôi tắt thử bằng `kill -9`) | tự mở lại sau 3,4 giây, chữ chưa lưu còn nguyên |
| Trang web bên trong bị sập (tôi cố ý) | tự phục hồi sau 1,6 giây, chữ chưa lưu còn nguyên |
| Chuột, bánh xe, bút, chạm giữ, vuốt, gõ Telex, Ctrl+C, Ctrl+V | chạy |

### Build

| Dự án | Lần đầu | Build lại từ đầu | Không đổi gì | Firmware |
|-------|---------|------------------|--------------|----------|
| Mẫu STM32F407 (PlatformIO) | 132 giây, gồm cả tải | 13 đến 14 giây | 5 giây | 1.584 byte |
| Mẫu STM32F407 (CMake) | 3 giây | 3 giây | chưa đo riêng | 1.272 byte |
| Mẫu ESP32 (PlatformIO) | 408 giây, gồm cả tải | 31 giây (trước khi sửa: 83) | 4 giây | 291.728 byte |
| ESP32-C3 | 219 giây | chưa đo riêng | chưa đo riêng | 319.584 byte |
| STM32 Arduino, có SSD1306 và ArduinoJson | 5 phút 23 giây, gồm cả tải | 40 giây (trước khi sửa: 47) | chưa đo riêng | 39.748 byte |
| Kiểu CubeMX, CMake và HAL (tôi tự dựng) | 10 đến 13 giây | 10 giây | chưa đo riêng | chưa ghi |
| Kiểu CubeMX, Makefile và HAL (tôi tự dựng) | 14 giây | 11 giây | chưa đo riêng | 7.296 byte |

Sửa một dòng rồi build lại: ESP32 8 giây, STM32F407 (PlatformIO) 6 đến 7 giây.

Hai dự án kiểu CubeMX do tôi tự dựng theo cấu trúc của CubeMX, không phải dự án xuất từ CubeMX thật.

Upload và Serial monitor khi chưa cắm mạch báo rõ lý do, ví dụ: "No ST-LINK is plugged in and no STM32 is in its USB bootloader" và "No serial port is plugged in. Check the cable: many carry power and no data."

![Build STM32F407](docs/screenshots/tab-s8/stm32-build.jpg)

![Build ESP32](docs/screenshots/tab-s8/esp32-build.jpg)

![Gợi ý code của HAL](docs/screenshots/tab-s8/completion.jpg)

### Extension

| Extension | Phiên bản | Kết quả |
|-----------|-----------|---------|
| Claude Code | 2.1.358 | mở được, dừng ở màn hình đăng nhập |
| PlatformIO IDE | 3.3.4 | nút Build chạy, Home mở được và tạo, mở dự án được |

![Claude Code](docs/screenshots/tab-s8/claude-code.jpg)

![PlatformIO Home](docs/screenshots/tab-s8/platformio-home.jpg)

## RAM và độ mượt

Cộng PSS của mọi tiến trình của ứng dụng, tính cả WebView. Máy có 7,1 GB dùng được.

| Lúc đo | Bản đầu tiên (1h) | Bản `3eace5f5` (4h20) | Còn trống, bản `3eace5f5` |
|--------|-------------------|-----------------------|---------------------------|
| Vừa mở, dự án STM32 cũ tự mở lại | 814 MB, 6 tiến trình | 877 MB, 8 tiến trình | 1.844 MB |
| Mở dự án STM32 và một file C | 845 MB, 7 tiến trình | như dòng trên | như dòng trên |
| Đang build STM32 | 804 MB, 11 tiến trình | 942 MB, 12 tiến trình | 1.807 MB |
| Ngay sau khi build | 733 MB | 820 MB, 8 tiến trình | 1.939 MB |
| Để yên 10 phút | 708 MB, 7 tiến trình | 825 MB, 10 tiến trình, có PlatformIO Home đang mở | 1.853 MB |

Bản `3eace5f5` được đo khi `clangd` đang đọc dự án (117 MB) và có thêm terminal. Hai cột vì vậy không so trực tiếp với nhau được. Hai extension Claude Code và PlatformIO IDE chiếm khoảng 150 đến 170 MB: ở bản đầu tiên, tắt chúng thì build STM32 còn 631 đến 659 MB.

- Build ESP32 với khung Claude Code đang mở cạnh bên: 1.160 MB, 14 tiến trình. Bộ nhớ còn trống thấp nhất thấy được lúc build là 1.543 MB.
- Cuộn và gõ ở 120 Hz: nửa số khung hình xong trong 8,3 ms, 95% trong 8,4 ms, 99% trong 16,7 ms.
- Số tiến trình cao nhất lúc build là 40, nhiều hơn mức 32 của Android. Không build nào bị ngắt, vì giới hạn này **đã tắt sẵn** trên máy bạn. Tôi không đổi cài đặt nào.
- Tăng số việc chạy song song không làm build nhanh hơn: ESP32 mất 80 đến 84 giây với 3, 4, 6 hay 8 việc (đo trước khi sửa). Nút thắt là `proot`, một tiến trình duy nhất.

## Màn hình

- **Ngang:** không thấy chỗ nào bị che.
- **Chia đôi:** dùng được. Thanh trạng thái từng mất nửa bên phải, đã sửa.
- **Dọc:** chỉ thử bằng cách giả lập kích thước trang, chưa xoay máy thật.
- **Bàn phím ảo:** chưa thử, vì bàn phím Book Cover đang gắn.

![Nửa màn hình](docs/screenshots/tab-s8/split-screen.jpg)

## Điều hỏng và đã sửa

| Thấy gì | Cách sửa | Commit |
|---------|----------|--------|
| Mọi lệnh `droidflash linux` dừng với `liblog.so: cannot open shared object file` | chương trình trong Debian không còn nhận thư viện của ứng dụng | `e48c3b2d` |
| `npm`, `npx`, `git submodule` dừng với `unable to open file "/system/bin/sh"` | chạy thẳng chương trình của hệ thống | `a771ba38` |
| Mỗi lần build hiện cảnh báo đỏ "Too many phantom processes" | im lặng khi Android đã tắt giới hạn | `03cec52e` |
| Nửa phải thanh trạng thái biến mất khi màn hình hẹp | nửa trái chiếm tối đa ba phần năm và cuộn được | `87dd3524` |
| Chạm vào chữ trong danh sách chọn nhiều mục không đánh dấu được | chạm vào chữ cũng tính | `a8a5e242` |
| Dự án ESP32 tải thừa 3,1 GB trình biên dịch RISC-V | mỗi chip chỉ tải bộ nó cần | `75ae50ed` |
| Mục Extensions không có PlatformIO IDE chính thức | cài từ **Embedded: Install Compilers** | `8d35959a` |
| Mọi mẫu đầy lỗi giả, không gợi ý được `<string.h>` | build xong thì báo cho `clangd` biết chỗ để header | `2d83a8d0`, `7b54430d`, `e1703488` |
| Lỗi giả còn nguyên sau lần build đầu (21 lỗi trong một `main.c`) | `clangd` khởi động lại khi thông tin dự án đổi | `e418097e`, `31f3e14b`, `3eace5f5` |
| PlatformIO Home tạo dự án ở thư mục không mở được | dự án mới vào thư mục dự án của ứng dụng | `89e34a92` |
| PlatformIO Home không mở được dự án: `IDE agent is not started` | bỏ phần proxy riêng của extension | `9af8bece` |
| PlatformIO đòi gỡ `clangd` | bỏ `clangd` khỏi danh sách gỡ | `febb1def` |
| Đóng terminal mà trình biên dịch vẫn chạy ngầm | build dừng cùng terminal | `fe94d9ed` |
| Lệnh git báo `'sh-i18n--envsubst' is not a git command` | shell tự điền thông báo | `606b37ea` |
| Ctrl+P, F1, Esc, Tab không ăn với phím không có mã quét | tự điền mã phím | `bf7530a2`, `aafa8cdc` |
| Gõ nhầm vào header thư viện là sửa luôn thư viện | các tệp đó mở ở chế độ chỉ đọc | `8b950fc5` |
| Dự án CMake mất nút Build khi có PlatformIO IDE | chỉ ẩn nút ở dự án PlatformIO | `fc4c8f42` |
| Build dừng với `Does not match the generator used previously` | tôn trọng cấu hình có sẵn | `1b87df58` |
| Build ESP32 mất 83 giây | đọc danh sách tệp mỗi thư mục một lần thay vì hỏi `proot` từng header | `f0518bc3` |
| Cài trình biên dịch dừng hẳn khi máy chủ báo bận (`The download answered 503`, gặp trên GitHub) | chờ rồi tải tiếp từ chỗ dở | `88cf989b` |
| Bấm Build ngay khi mở dự án báo `command 'platformio-ide.build' not found` | cú bấm được giữ lại và chạy khi PlatformIO sẵn sàng | `8558f995` |

Về bản tăng tốc ESP32: 556 tệp đối tượng của năm dự án được so với khi không dùng nó. 554 tệp giống từng byte; hai tệp còn lại ghi giờ build nên lần nào cũng khác.

## Điều còn vướng

- **Build khi ứng dụng bị che:** STM32 mất 53 đến 55 giây thay vì 14. Android dồn ứng dụng vào bốn nhân chậm; ứng dụng không đổi được điều này. Chia đôi màn hình thì không bị.
- **Ctrl+Space** không mở gợi ý: chỉ phím Ctrl tới được ứng dụng, có lẽ Android giữ phím còn lại. Dùng **Ctrl+I**. Tôi gửi phím qua adb, chưa thử bằng tay trên bàn phím.
- Có một lần phím Esc gửi qua adb không tới ứng dụng. Thử lại ba lần thì đều được, nên tôi chưa rõ nguyên nhân.
- **Khóa ký:** APK của nhánh `tab-s8-device` không cài đè được lên bản đang có. Chỉ dùng APK của nhánh `tab-s8`.
- PlatformIO IDE thỉnh thoảng hiện lời mời chấm điểm. Tôi để nguyên.

## Chưa thử

- Nạp code và Serial monitor với mạch thật.
- Claude Code sau khi đăng nhập.
- Bàn phím ảo, xoay máy thật, tắt màn hình khi đang build.
- Dự án trên bộ nhớ dùng chung hoặc thẻ nhớ.
- Bản APK tối ưu `com.vscodroid.tabs8`.

## Phiên bản trên máy và kết quả GitHub

Trên máy đang là APK tối ưu của nhánh `tab-s8`, commit `52d330c4`, cài đè lúc 20h18 ngày 25/12. Phần còn lại của mục này ghi lại lần thử đêm, với commit `2a7dcc68` cài lúc 5h09, có đủ mọi bản sửa trong bảng trên. PlatformIO IDE đã cài từ trước nên tôi vá tay cho giống bản cài mới.

Thử lại với đúng bản này:

| Việc | Kết quả |
|------|---------|
| Lần mở đầu sau khi cài đè | 14,6 giây, dự án giữ nguyên từng byte |
| Build lại từ đầu | STM32F407 13,7 giây, ESP32 31,7 giây, CMake 2 giây |
| RAM sau khi build xong | 745 MB, 6 tiến trình, còn trống 2.209 MB |
| Sập hoặc lỗi giả trong trình soạn thảo | không có |

Khi cài APK khác, đừng chọn bản cũ hơn `88cf989b`: nó sẽ ghi đè phần extension và mất ba bản sửa cuối.

| Commit | Kết quả trên GitHub |
|--------|---------------------|
| `3eace5f5` | đạt toàn bộ: APK, phép thử Kotlin, ba mẫu, mọi phép kiểm tra |
| `f0518bc3` | APK, phép thử Kotlin và ba mẫu đạt; một phép kiểm tra hỏng do lỗi trong chính phép thử, đã sửa ở `86fec4ad` |
| `86fec4ad` | đạt toàn bộ |
| `8558f995` | phép kiểm tra đạt; job mẫu dừng vì máy chủ tải Debian báo 503, từ đó có bản sửa `88cf989b` |
| `88cf989b` | đạt toàn bộ |
| `b1b7408c` | đạt toàn bộ, lần này các mẫu được build cùng thư viện tăng tốc |
| `2a7dcc68` (`tab-s8`, bản trên máy) | ba mẫu và mọi phép kiểm tra đạt, APK đã build; phép thử Kotlin còn chạy lúc 5h34. Mã nguồn giống `b1b7408c`, chỉ khác báo cáo và ảnh |

## Những việc tôi đã làm trên máy bạn

- Chỉ cài và cài đè `com.vscodroid.debug`. Không gỡ ứng dụng nào, không đổi cài đặt hệ thống.
- Khi thử chia đôi màn hình, ứng dụng CAD của bạn hiện lên trong chốc lát. Tôi cũng mở Cài đặt cạnh ứng dụng và mở hộp chọn thư mục của Android. Tôi không thay đổi gì ở cả ba.
- Có lúc lệnh thử của tôi gõ nhầm vào header `stm32f4xx_hal.h` của ST và được tự lưu. Tôi đã xóa phần đó, tệp giống hệt bản của ST. Vì chuyện này mà các tệp thư viện giờ chỉ đọc.
- Tôi cố ý làm sập trang web bên trong và tắt tiến trình của ứng dụng, mỗi thứ một lần. Tôi cũng tạm tắt rồi bật lại vài extension để đo RAM, và xóa nhật ký `logcat` một lần.
- Dự án và tệp thử của tôi đã xóa. Còn lại ba mẫu: `pio-stm32f407`, `stm32f407-cmake`, `pio-esp32`. Tên các dự án thử có thể còn trong danh sách mở gần đây.

## 29/12/2026: dự án trong ứng dụng Files, và adb chạy trong VSCodroid

Bản dựng `021dd25b` (nhánh `tab-s8`), cài đè lúc 12:41. Theo yêu cầu của người dùng chỉ kiểm tra nhanh.

| Việc | Kết quả |
|---|---|
| Cài đè | được, dự án và cuộc trò chuyện Claude Code còn nguyên |
| **Show Projects in Android's Files App** từ nút góc dưới bên trái | Files mở đúng `~/projects`, thấy đủ 5 thư mục và `README.md`; mở được dự án trống `du-an-moi` |
| Chép vào, chép ra, đổi tên, xóa trong Files; hộp chọn thư mục của app không hiện mục VSCodroid | chưa thử trên máy, chỉ có bài thử tự động cho phần tạo, đổi tên, xóa |
| `adb` của Termux (37.0.1) chạy trong terminal, nối vào chính máy qua `127.0.0.1:5555` | được: chạy lệnh, chụp màn hình; còn dùng được sau khi cài đè |
| Claude Code trong VSCodroid tự gọi `adb` | lần đầu lỗi `Permission denied`: Bash của nó không có bộ nạp của terminal. Đã đổi `adb` thành script Python để đi qua bảng lệnh của app; trong `sh` và `bash` không có bộ nạp thì chạy được. Claude Code (Sonnet 5.6) gọi lại bản mới: được, tự đọc tên máy và pin, chụp màn hình rồi mô tả đúng. Sau khi tắt hẳn và mở lại app: app tự ghi lại lệnh, `bash` không có bộ nạp và Claude Code đều chạy được |
| Nối lại sau khi khởi động lại máy | chưa thử; cần chạy lại `adb tcpip 5555` từ laptop |
