# Việc trên laptop với Tab S8 cắm cáp

Dành cho Claude Code chạy trên laptop, không có người trực. Đọc `TAB_S8.md` trước.

## Giới hạn

- Chỉ đụng tới gói `com.vscodroid.debug` trên máy tính bảng. Không gỡ, không xóa dữ liệu của ứng dụng nào, kể cả gói này. Không đổi cài đặt hệ thống của máy.
- Không nạp code vào mạch nào. Không đăng nhập tài khoản nào thay chủ máy.
- Làm trên nhánh `tab-s8-device`. Nhánh `tab-s8` do phiên Claude trên đám mây giữ.
- Không dừng lại để hỏi. Việc nào cần chủ máy thì ghi vào báo cáo rồi làm việc tiếp theo.
- Chỉ ghi điều đã thấy tận mắt. Chưa thử thì ghi là chưa thử.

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
