# Preset Formatting (Profile & Preset Guard)

ส่วนเสริมสำหรับ SillyTavern และ TauriTavern รุ่น 2.0.0 — แยกบทบาทให้กระชับและเสถียรขึ้น เน้นดูแล **ล็อก preset ประจำแชท**, **ย้ายล็อก preset เก่า → ใหม่**, **ป้องกัน Connection Profile พัง (Profile Guard)** และ **คงสถานะ Regex scripts**

> ตั้งแต่ v2.0.0 ช่องเลือก Chat Completion preset และปุ่มหมุดล็อกแชทบนแถบด้านบนย้ายไปเป็นส่วนหนึ่งของ [Chat Top Bar](https://github.com/inathael-58/TauriTavern-Chat-top-bar) (v1.4.0 ขึ้นไป) โดยตรง และตัดส่วน Advanced Formatting ประจำ preset ออก

## ติดตั้ง

ใน SillyTavern เปิด **Extensions → Install extension** แล้ววาง URL นี้:

```
https://github.com/inathael-58/SillyTavern-PresetFormatting
```

## ความสามารถหลัก

### 1. ล็อก preset ประจำแชท
- บันทึกชื่อ Chat Completion preset ไว้ใน `chat_metadata.presetFormatting.lockedPreset`
- เปิดแชทเมื่อไหร่จะสลับไป preset นั้นให้โดยไม่แตะ Connection Profile
- กดปุ่มหมุดบน Chat Top Bar, กดในหน้าตั้งค่า, หรือใช้คำสั่ง `/preset-lock` (`off` = ปลดล็อก, `?` = ดูชื่อ preset ที่ล็อกไว้)
- มีระบบกันลูปเมื่อชนกับส่วนเสริมอื่น (เช่น Character Locks / STCL) และเตือนในหน้าตั้งค่า
- แชทที่แตก branch (รวมถึงผ่าน [Alternate Universe](https://github.com/inathael-58/SillyTavern-Alternate-Universe)) จะรักษาและย้ายล็อกต่อได้ทันที

### 2. ย้ายล็อก preset เก่า → ใหม่
- เมื่อนำเข้า preset ใหม่ (หรือกด **เป็นเวอร์ชันใหม่ของ…** ในหน้าตั้งค่า) สามารถคงชื่อเวอร์ชันใหม่ไว้ แล้วผูกคู่ `ชื่อเก่า → ชื่อใหม่`
- แชทที่ล็อกชื่อเดิมจะอัปเดตเป็นชื่อใหม่ให้อัตโนมัติเมื่อเปิด และ Connection Profile ที่อ้างชื่อเดิมจะอัปเดตให้ทันที
- รองรับการเปลี่ยนชื่อ preset (`PRESET_RENAMED`) และการเพิ่ม/ลบคู่ย้ายล็อกเองในหน้าตั้งค่า

### 3. ป้องกัน Connection Profile (Profile Guard)
- **URL Sanity Guard**: ตรวจช่อง Server URL และ Reverse Proxy ก่อนกด Save/Update ถ้าพบค่าคล้าย API key (`sk-`, `AIza`, `gsk_`, `xai-`, `hf_`, `Bearer `, โทเค็นยาว 24+ ตัวอักษร) หรือ URL ผิดรูป จะหยุดการบันทึกและคืนค่า URL เดิมให้ทันที
- **กัน iOS WebKit AutoFill**: ตั้ง `autocomplete="off"` และ `data-lpignore="true"` ให้ช่อง URL เพื่อลดโอกาสที่เบราว์เซอร์หยอด API key ลงช่อง URL เอง
- **Pre-Save Force Commit**: บังคับ blur และส่งอีเวนต์ `input`/`change` ก่อน Connection Manager อ่านค่า ลดปัญหาแก้ค่าแล้วไม่ติดบน iOS
- **Safe localStorage Snapshots**: เก็บสำเนาเฉพาะฟิลด์ปลอดภัย (`id`, `name`, `mode`, `api`, `api-url`, `model`, `proxy`) ลง `localStorage` (`pf_cp_snapshots_v1`) โดยไม่เก็บ `secret-id` หรือ API key รองรับถ่าย Snapshot, ส่งออก/นำเข้า JSON, และตรวจแก้ค่าที่พัง
- **Smart Auto-Heal (ไม่เด้งไปมากับ Chat Auto Backup)**:
  - กู้ URL ที่พังคืนจาก Snapshot อัตโนมัติ
  - กู้ค่าที่เด้งกลับภายใน 60 วินาทีหลังกด Save (พร้อมแถบแจ้งเตือนให้แตะเพื่อเก็บค่าใหม่แทนได้)
  - รับอีเวนต์ `chatautobackup:cp-synced` และ `chatautobackup:cp-deleted` จาก Chat Auto Backup (v2.16.3+) เพื่ออัปเดต Snapshot ตามการซิงค์จากอีกเครื่องโดยไม่เกิดการทับกันไปมา
  - มีระบบหยุดกู้อัตโนมัติถ้าวนซ้ำเกิน 3 ครั้งใน 20 วินาที
- **ล้าง Settings Preset ออกจาก Connection Profile**: ลบ `preset` ออกจากทุก Chat Completion profile และตั้ง `exclude` เพื่อไม่ให้การสลับโปรไฟล์เชื่อมต่อมาทับล็อกแชท พร้อมปุ่ม **ย้อนกลับ**

### 4. Regex scripts
- **เปิด Scoped scripts เสมอ** / **เปิด Preset scripts เสมอ**: เปิดสคริปต์ regex ของการ์ดหรือ preset กลับอัตโนมัติเมื่อถูก Regex Preset ปิดไป พร้อมระบบกันลูป

## ประวัติเวอร์ชัน

- **2.0.0** รีแฟกเตอร์เป็น Profile & Preset Guard แบบกระชับ: เพิ่ม Connection Profile Guard (URL Sanity Guard, iOS AutoFill hardening, Pre-Save Force Commit, Safe Snapshots, Smart Auto-Heal และรับอีเวนต์ซิงค์จาก Chat Auto Backup), เพิ่ม API `getChatLockState` / `toggleChatLock` และอีเวนต์ `pf:lock-changed` สำหรับ Chat Top Bar v1.4.0, ตัด Advanced Formatting ประจำ preset และโค้ดฉีด Top Bar ออก
- **1.6.0** คงชื่อ preset เวอร์ชันใหม่ตอนแทนที่ และย้ายล็อกแชทอัตโนมัติ
- **1.5.1** รองรับการเกาะช่อง preset ลงใน Chat Top Bar
