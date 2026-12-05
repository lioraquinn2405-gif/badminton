-- Quỹ CLB & phạt vi phạm: chạy file này MỘT LẦN trong Supabase: SQL Editor -> New query -> dán -> Run
-- (chỉ thêm bảng/cột mới, không đụng dữ liệu đang có)

create table if not exists fund_entries (
  id text primary key,
  ref text unique,                  -- khoản tự động: 'auto|tuần|ngày|tên đăng nhập' (chống trừ trùng)
  username text not null,
  name text not null,
  type text not null,               -- 'pay' hoặc mã mức phạt
  label text not null,
  amount int not null,              -- dương = đóng quỹ, âm = bị trừ
  date text not null,
  week_key text,
  day int,
  note text,
  at text not null,
  voided boolean not null default false,
  voided_by text,
  created_by text
);

create table if not exists absences (
  week_key text not null,
  day int not null,
  username text not null,
  name text not null,
  at text not null,
  late boolean not null default false,  -- true = báo trong ngày chơi (muộn)
  primary key (week_key, day, username)
);

alter table fund_entries enable row level security;
alter table absences enable row level security;
alter table settings add column if not exists fund jsonb;

notify pgrst, 'reload schema';
