-- Điểm danh bằng mã QR: chạy file này MỘT LẦN trong Supabase: SQL Editor -> New query -> dán -> Run
-- (không xóa hay đổi dữ liệu hiện có)

create table if not exists attendance (
  week_key text not null,            -- ngày Thứ 2 của tuần, YYYY-MM-DD
  day int not null,                  -- 0 = Thứ 2 ... 6 = Chủ nhật
  name text not null,                -- họ tên hiển thị (khớp với lịch)
  username text,
  at text not null,                  -- thời điểm điểm danh (ISO)
  lat double precision,
  lng double precision,
  dist int,                          -- khoảng cách tới sân lúc quét (mét)
  late boolean not null default false,
  method text not null default 'qr', -- 'qr' = tự quét, 'admin' = quản trị viên điểm danh hộ
  primary key (week_key, day, name)
);
alter table attendance enable row level security;   -- không tạo policy: chỉ server (service-role) truy cập được

-- vị trí sân, thời gian mở điểm danh, phiên bản mã QR
alter table settings add column if not exists venue jsonb;

notify pgrst, 'reload schema';
