# Fastboy Monitor + newzensite MCP

Bộ công cụ làm ticket web Newzensite:

- **Fastboy Monitor**: cửa sổ trên máy, hiện ticket CRM của bạn, có công cụ làm nhanh **không tốn token** (popup, giá/dịch vụ, gallery, SĐT/link/giờ, đóng/mở web, tuyết rơi), ghi sổ ticket để dán sheet cuối ngày, gửi Internal note.
- **newzensite MCP**: cho Claude Code / Antigravity / Codex đọc ticket, sửa và build web Newzensite, chụp màn hình kiểm tra.

Cần **Windows**, **Node.js 22+**, Edge hoặc Chrome.

## Cài đặt (5 phút)

Hướng dẫn từng bước cho người dùng: **HUONG DAN SU DUNG.txt**.

1. Giải nén `fastboy-monitor-FULL.zip` (có sẵn Node, không cần cài gì) hoặc `fastboy-monitor-LITE.zip` (máy cần Node 22+: `winget install OpenJS.NodeJS.LTS`).
2. Bấm đúp **Cai-dat.cmd**. Script chép tool vào `%LOCALAPPDATA%\newzensite-mcp`, tạo icon **Fastboy Monitor** ngoài Desktop + Start Menu, thêm server `newzensite` vào Antigravity / Codex nếu máy có (file cấu hình cũ sao lưu `.bak`). Không cần quyền admin.
3. Bấm đúp icon **Fastboy Monitor**: tool chạy ngầm và mở cửa sổ ở **http://127.0.0.1:4747** (dùng `127.0.0.1`, đừng dùng địa chỉ khác).

Dùng cho Claude Code ở mọi thư mục:
```powershell
claude mcp add --scope user newzensite -- node "%LOCALAPPDATA%\newzensite-mcp\server.mjs"
```

## Kết nối lần đầu

| Cái gì | Làm sao |
|---|---|
| **Newzen** | Bấm **Đăng nhập Newzen** trên Monitor, dán token vào trang mở ra (trang chỉ chạy trên máy bạn). |
| **CRM** | Chrome > `chrome://extensions` > bật Developer mode > **Load unpacked** > chọn `%LOCALAPPDATA%\newzensite-mcp\crm-bridge`. Mở và đăng nhập `crm.fastboy.dev`, extension tự đưa phiên cho Monitor và tự gia hạn. |
| **AI** (không bắt buộc) | Chỉ cần nếu muốn AI tự làm ticket khó. Chạy `login-claude.ps1` (Claude Code) hoặc dán API key ở tab **Cài đặt**. Không có AI thì các công cụ 0 token vẫn chạy đủ. |

## Dùng hằng ngày

- **Tab Ticket**: ticket CRM đang giao cho bạn, chia *Chưa làm / Cần bạn / Đang làm / Đã làm*. Bấm 1 ticket để xem AE nhờ gì và nút công cụ hợp với ticket đó.
- **Công cụ 0 token**: mỗi công cụ cho xem trước thay đổi, bấm mới sửa web thật, build xong **tự kiểm tra trên web** (máy tính + điện thoại) rồi ghi sổ. Đang chạy thì góc dưới trái có thanh tiến trình.
- **Tự làm ticket** (công tắc, mặc định TẮT): bật lên thì cứ vài phút tool tự xem ticket mới. Popup có ghi rõ ngày hết hạn được làm luôn (0 token). Slide hết hạn = slide có ngày tắt đã qua (CMS hiện "Expired"): tự xóa; slide không đặt ngày thì giữ, không hỏi. Chỗ không chắc (ngày lạ, poster quá dọc, ticket có việc khác…) thì dừng ở **Cần bạn** kèm lý do và nút làm tiếp, ví dụ *Chọn slide để gỡ*.
- **Làm luôn (0 token)** trên từng ticket: tool đọc chữ AE và tự làm popup, giá dịch vụ AE gõ bằng chữ (thêm / đổi giá, đúng nhóm AE ghi), link booking mới (web mới còn nút Book `/#` thì điền vào header / footer / `link_booking`), SĐT mới, thêm / gỡ tuyết rơi (`quick-auto.mjs`, `service.mjs` `ruleOps`). Có bộ nhận diện ảnh thì thêm gallery và ticket "popup + ảnh tiệm" (xem dưới). Không chắc (ảnh menu, nhờ bỏ dịch vụ, web có nhiều link/số cũ khác nhau, ticket còn việc khác) thì dừng ở **Cần bạn** kèm lý do; có AI thì AI làm tiếp.
- **Thay cả menu mới** (tab Giá dịch vụ): dán menu (`# Nhóm`, `## Full Set`, `Tên | $Giá | mô tả`), tool đọc blueprint trong `component-library/components/<block>.yml` của template, dựng lại các block nhóm dịch vụ, giữ ảnh + ghi chú nhóm cũ cùng tên, rồi tự đọc lại file mới để chắc đúng menu trước khi build.
- Bảng ticket hỏi CRM khoảng 20 giây một lần và ngay khi quay lại cửa sổ; ticket đã đóng / chuyển người trên CRM tự biến khỏi bảng (sổ vẫn giữ). Popup AE không ghi ngày hết hạn: để không thời hạn, không dừng hỏi.
- **Sổ ticket**: cuối trang. **📋 Copy dán sheet** đúng thứ tự cột sheet team. Nút **Báo AE là đã xong** gửi Internal note, luôn hỏi lại trước khi gửi.

### Nhận diện ảnh (tùy chọn, 0 token)

Tab **Cài đặt** > **Cài bộ nhận diện ảnh** (`vision-setup.mjs`): tải `@huggingface/transformers` + `tesseract.js` vào `%LOCALAPPDATA%\newzensite-mcp-vision` (npm, `--ignore-scripts`; máy không có npm thì tự tải npm từ registry), chỉ giữ engine ONNX của Windows (~290 MB), rồi tải model CLIP + dữ liệu OCR tiếng Anh vào `%USERPROFILE%\.newzensite-mcp\models` một lần. Không nằm trong zip, cập nhật tool không mất. Header Monitor hiện **Nhận diện ảnh ✓ / chưa cài**.

- `vision.mjs`: `kindOf(ảnh)` → nail / salon / poster / other (chỉ nhận khi chắc, không chắc = other → Cần bạn); `textOf(ảnh)` đọc chữ; `datesIn(chữ)` lấy ngày in trên poster.
- **Gallery**: AE ghi mục nào thì up mục đó; không ghi thì ảnh nail → mục nail, ảnh tiệm → mục salon (gallery 1 mục thì up vào đó). Ảnh trong `.zip` tự giải nén (`fflate`); HEIC, link Drive/Dropbox → Cần bạn.
- **Popup + ảnh tiệm** (kind `mixed`): popup trước, gallery sau; phần nào sổ ghi đã làm (sau tin nhắn AE mới nhất) thì bỏ qua.
- **Popup**: AE không ghi EXP → ngày in trên poster (ngày muộn nhất); ngày đã qua hết → Cần bạn. Alt từ tên file vô nghĩa ("6.png") → đặt theo chữ trên poster.
- Chưa cài: mọi thứ như cũ, ticket có ảnh dừng ở Cần bạn. "Tự làm ticket" có ô **Gallery**; ticket `mixed` cần tích cả Popup và Gallery.

Quy tắc popup đã có sẵn trong tool: nâng plugin Announcement + chỉnh múi giờ theo địa chỉ tiệm trước, xóa slide hết hạn, giữ slide khác, poster mới lên đầu, ngày hết hạn = ngày AE ghi → ngày in trên poster → không có thì để trống.

## Bảo mật

- **Token, phiên CRM, API key, sổ ticket** chỉ nằm trên máy bạn ở `%USERPROFILE%\.newzensite-mcp`, **không có trong gói zip** và không bao giờ đi qua chat. Đừng gửi thư mục này cho ai. Token, phiên CRM và key AI được **mã hóa bằng tài khoản Windows** (DPAPI): copy sang máy khác hay tài khoản Windows khác thì không đọc được. Vì vậy đừng dùng chung tài khoản Windows.
- Popup: nếu popup của tiệm vừa bị sửa trong 15 phút (người khác, AI khác hay Monitor khác), tool dừng ở **Cần bạn** để khỏi up trùng poster; xem web xong bấm **Đã xem web, vẫn làm**.
- Monitor chỉ mở trên máy bạn (`127.0.0.1`), không ai trong mạng truy cập được. Trang web lạ không gọi được Monitor (chặn theo địa chỉ và nguồn gửi).
- **Mọi thay đổi xóa nội dung đang có trên web đều bị chặn** cho tới khi người dùng đồng ý (`allow_remove`). Rollback phải xác nhận.
- **AI tự làm ticket** chạy trong chế độ khóa: chỉ được dùng các tool sửa web cần cho loại ticket đó, **chỉ sửa được project của đúng tiệm trong ticket**, không đọc/ghi file trên máy, không tải link nội bộ, không gửi note CRM, không rollback. Mật khẩu / OTP AE dán trong ticket được che trước khi tới AI và trước khi ghi log.
- Ticket tạo / add account: tool không làm, để người làm.

## Cập nhật / gỡ

- Cập nhật: giải nén bản mới và chạy lại `install.ps1` (token và sổ ticket giữ nguyên). Tắt Monitor cũ trước (đóng cửa sổ node hoặc khởi động lại máy).
- Gỡ: xóa `%LOCALAPPDATA%\newzensite-mcp` (và `%LOCALAPPDATA%\newzensite-mcp-vision` nếu có), xóa mục `newzensite` trong `%USERPROFILE%\.gemini\antigravity\mcp_config.json` (và `.codex\config.toml` nếu có). Muốn xóa luôn token và sổ: xóa `%USERPROFILE%\.newzensite-mcp`.

## Tool MCP (cho Claude Code / Antigravity / Codex)

| Nhóm | Tool |
|---|---|
| Đăng nhập | `login`, `token_status`, `crm_login`, `crm_status` |
| Ticket | `my_tickets`, `read_ticket`, `ticket_done`, `tickets_today`, `crm_note` (chỉ gửi sau khi người dùng duyệt), `ask_user` (hỏi bằng nút trên Monitor), `open_monitor` |
| Project | `project_info`, `find_projects`, `set_timezone`, `install_plugin`, `upgrade_plugin` |
| Code | `list_files`, `read_file`, `search_files`, `edit_file`, `stage_file(s)`, `list_staged`, `unstage`, `build`, `build_status`, `build_logs`, `pull_project`, `push_files` |
| Lịch sử | `activity`, `activity_diff`, `deployment_diff`, `rollback` (phải `confirm: true`) |
| Media | `list_media`, `preview_media`, `upload_media` (từ file hoặc link, ảnh nặng tự nén) |
| Kiểm tra | `screenshot`, `check_popup`, `check_contrast` |

Log thao tác ở `%USERPROFILE%\.newzensite-mcp\activity.jsonl` (tự xoay vòng 20 MB); token, cookie, mật khẩu không bao giờ được ghi.
