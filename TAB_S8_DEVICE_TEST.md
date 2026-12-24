# Việc trên laptop với Tab S8 cắm cáp

Dành cho Claude Code chạy trên laptop, không có người trực. Đọc `TAB_S8.md` trước.

## Giới hạn

- Chỉ đụng tới gói `com.vscodroid.debug` trên máy tính bảng. Không gỡ, không xóa dữ liệu của ứng dụng nào, kể cả gói này. Không đổi cài đặt hệ thống của máy.
- Không nạp code vào mạch nào. Không đăng nhập tài khoản nào thay chủ máy.
- Làm trên nhánh `tab-s8-device`. Nhánh `tab-s8` do phiên Claude trên đám mây giữ.
- Không dừng lại để hỏi. Việc nào cần chủ máy thì ghi vào báo cáo rồi làm việc tiếp theo.
- Chỉ ghi điều đã thấy tận mắt. Chưa thử thì ghi là chưa thử.

## Tài nguyên và cách dùng

Laptop: Ryzen 7 8845HS (8 nhân, 16 luồng), 16 GB RAM, rảnh cả đêm. Chủ máy cho dùng thoải mái laptop và GitHub Actions để build và thử.

- **Sửa nhanh, không cần APK:** hầu hết phần nạp chip là JavaScript và Python trong extension `vscodroid.vscodroid-embedded-1.0.0`. Bản debug cho dùng `run-as`: `adb push` file vào `/data/local/tmp`, rồi `adb shell run-as com.vscodroid.debug cp` vào `files/home/.vscodroid/extensions/`, tải lại cửa sổ (lệnh **Developer: Reload Window**). Thử xong mới commit.
- **Đổi Kotlin, manifest, thư viện:** đẩy nhánh `tab-s8-device`, workflow **Tab S8** build APK trong khoảng 8 phút. Dùng cách này trước.
- **Build tại laptop** chỉ khi WSL2 đã có sẵn: `bash scripts/build-all.sh` (cần JDK 17, Android SDK và NDK 27.2.12479018 bản Linux, Node 24, `bsdtar`, `gnupg`, và `gh` đã đăng nhập). Không cài WSL mới vì phải khởi động lại máy, phiên này sẽ mất. APK build ở laptop ký khóa khác bản từ GitHub nên không cài đè được: chỉ dùng để kiểm tra build, còn cài lên máy thì lấy bản từ GitHub.
- **RAM 16 GB:** mỗi lúc một bản build Gradle, tối đa 10 luồng, WSL tối đa 8 GB. Không chạy máy ảo Android: bản này chỉ có arm64, máy x86 không chạy được.
- **Song song được:** trong lúc tablet tải trình biên dịch hoặc GitHub đang build, đọc log, viết phép thử, sửa lỗi khác.

## Vòng lặp

Thử, ghi lỗi, sửa, thử lại trên máy thật. Lặp tới khi hết lỗi trong danh sách hoặc tới 5h15 sáng giờ Việt Nam. Từ 5h15 chỉ viết báo cáo, và phải đẩy lên trước 5h45. Đẩy commit thường xuyên để không mất việc.

Thứ tự ưu tiên khi thiếu thời gian:

1. Ứng dụng mở được, không sập, terminal chạy.
2. Cài trình biên dịch và build mẫu STM32F407 trên máy.
3. Extension Claude Code và PlatformIO mở được.
4. RAM và độ mượt.
5. Mẫu ESP32, rồi giao diện khi xoay và chia đôi màn hình.

## Phân việc

| Phiên | Nhánh | Việc |
|-------|-------|------|
| Đám mây | `tab-s8` | Phép thử Kotlin, biên dịch mẫu trên arm64, sửa lỗi build |
| Laptop | `tab-s8-device` | Mọi thứ cần máy thật |

Khoảng mỗi giờ `git fetch` rồi `git merge origin/tab-s8` vào nhánh laptop để nhận bản sửa. Không đẩy thẳng lên `tab-s8`, không force push.

## Lưu ý đã biết (4h00 ngày 25/12)

- `bf7530a2` đạt mọi thứ trên GitHub: APK, 7308 phép thử Kotlin, cả ba mẫu, mọi phép kiểm tra. Đây là bản dự phòng nếu bản sau có lỗi.
- Mọi commit của laptop tới `3eace5f5` đã được soát và gộp vào `tab-s8`.
- **Chốt lúc 5h00:** sau giờ đó không đổi Kotlin, C, thư viện hay extension nữa, để APK cuối kịp chạy hết phép thử trước 6h. Từ 5h00 chỉ thử và viết báo cáo.
- **Còn thiếu trong báo cáo:** bảng RAM (bước 7: lúc vừa mở; khi mở dự án STM32 và một file C; khi đang build; sau 10 phút để yên), và một lần chạy lại các bước chính trên APK mới nhất của `tab-s8` cài đè lên máy.
- **APK cài đè được lên máy** là bản của nhánh `tab-s8` (khóa ký giống bản đang cài). Sau mỗi lần gộp, lấy bản mới nhất từ lần chạy của nhánh đó, cài đè rồi thử lại các bản sửa Kotlin và C (thanh trạng thái, danh sách chọn, `/system/bin/sh`), vì trước đó chúng chỉ được thử tạm.
- Hai phép thử `PhantomLimitTest` hỏng trên GitHub vì gọi qua `buildProcessEnvironment`; đã sửa ở `tab-s8`. Hãy gộp `tab-s8` trước khi sửa tiếp hai file đó.
- Mọi phép thử Kotlin mất 35 phút mỗi lần, chạy sau khi APK đã tải lên, nên không cần chờ chúng để lấy APK. Gom commit rồi đẩy một lần, để không có quá nhiều lần build xếp hàng.
- Lần build đầu tiên trên GitHub mất 15 phút cho mỗi nền tảng vì kho PlatformIO tải chậm, có lúc báo 504 rồi tự thử lại.
- Trên Debian arm64 thật, cài trình biên dịch mất 68 giây. Trên máy tính bảng sẽ lâu hơn.
- PlatformIO không có GCC 7 cho arm64, nên `lib/pio_arm64.py` đổi sang GCC 9.3. Lần build STM32 đầu tiên phải tải bản này và HAL của ST.
- Android không cho chạy file trong bộ nhớ ứng dụng. Trình biên dịch chỉ chạy qua `droidflash linux run` (proot). Lỗi `Permission denied` khi chạy trực tiếp là bình thường.
- `proot` cần `libtalloc.so.2` và `libandroid-shmem.so` trong `files/usr/lib`. Nếu `droidflash linux` báo thiếu thư viện thì xem hai file này trước.
- Android 12 trở lên có thể giết bớt tiến trình con khi quá 32. Nếu build bị ngắt giữa chừng, xem `adb logcat` có `PhantomProcessRecord` không và thử `VSCODROID_PIO_JOBS=2`. Không tự đổi cài đặt hệ thống, chỉ ghi vào báo cáo.
- Lần mở đầu giải nén vài phút, màn hình đứng ở thanh tiến trình là bình thường.

## Các bước

1. `git pull`, rồi `git switch -c tab-s8-device`. `adb devices` phải thấy đúng một máy ở trạng thái `device`.
2. Tìm `VSCodroid-Tab-S8.zip` trong thư mục Downloads, giải nén, `adb install -r app-debug.apk`. Nếu báo khác chữ ký thì dừng việc cài và ghi lại, không gỡ bản cũ.
3. Mở ứng dụng, chờ cài đặt lần đầu xong (vài phút), chụp màn hình bằng `adb exec-out screencap -p`. Lưu `adb logcat` của gói này và tìm lỗi sập.
4. Điều khiển giao diện: bản debug cho phép gỡ lỗi WebView, nên dùng `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>` với Playwright (`connect_over_cdp`) hoặc gọi thẳng giao thức DevTools. Không được thì dùng `adb shell input`.
5. Trong terminal của ứng dụng chạy và ghi lại kết quả:
   - `droidflash` và `droidflash list` (chưa cắm mạch thì phải báo là không có gì).
   - `droidflash linux install platformio stm32` (khoảng 1,7 GB, cần Wi-Fi). Ghi thời gian.
   - **Embedded: New Project** cho cả ba mẫu, rồi **Build**. Ghi thời gian build lần đầu và lần hai.
6. Từ mục Extensions cài **Claude Code** và **PlatformIO IDE**. Kiểm tra cả hai mở được, ghi phiên bản. Với Claude Code dừng ở màn hình đăng nhập.
7. Đo RAM bằng `adb shell dumpsys meminfo com.vscodroid.debug` và `adb shell ps -A -o PID,RSS,ARGS`: lúc vừa mở; khi mở dự án STM32 và một file C; khi đang build; sau 10 phút để yên.
8. Xoay ngang, dọc, và chia đôi màn hình: chụp lại, tìm chỗ bị che hoặc quá nhỏ để chạm.
9. Lỗi nào sửa được thì sửa, mỗi lỗi một commit, chạy phép thử liên quan (`node scripts/test-embedded.js` cần Linux hoặc WSL). Đẩy nhánh `tab-s8-device`; GitHub sẽ build APK mới trong tab Actions. Nếu `gh` đã đăng nhập thì tải bản đó về, cài đè và thử lại.
10. Viết `TAB_S8_DEVICE_REPORT.md`: điều chạy được, điều hỏng kèm log, bảng RAM, ảnh chụp, việc chủ máy phải tự làm. Commit và đẩy.
