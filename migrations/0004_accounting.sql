-- 会計ソフトへの書き出し（日計）のための項目
--
-- 1. 商品ごとに「飲食料品かどうか」。飲食料品はテイクアウトで軽減税率 8%、店内は 10%。
--    お酒・飲食料品でないもの（グッズなど）は 0 にすると、テイクアウトでも 10%。
ALTER TABLE menu_items ADD COLUMN reduced_tax INTEGER NOT NULL DEFAULT 1 CHECK (reduced_tax IN (0, 1));

-- 2. 注文の品目ごとの税率（注文した時点のものを残す。あとでメニューを直しても変わらない）
ALTER TABLE order_items ADD COLUMN tax_rate INTEGER NOT NULL DEFAULT 10 CHECK (tax_rate IN (8, 10));

-- これまでのテイクアウトの品目は、飲食料品とみなして 8% にする（お酒があった場合は、書き出した後に会計ソフトで直す）
UPDATE order_items SET tax_rate = 8
WHERE order_id IN (SELECT o.id FROM orders o JOIN checks c ON c.id = o.check_id WHERE c.kind = 'takeout');

-- 3. 伝票の支払い方法。これまでの会計済み伝票は NULL（未記録）のまま
--    cash（現金）/ card（クレジットカード）/ qr（QRコード決済）/ emoney（電子マネー）/ other（その他）
ALTER TABLE checks ADD COLUMN payment_method TEXT CHECK (payment_method IS NULL OR payment_method IN ('cash', 'card', 'qr', 'emoney', 'other'));

CREATE INDEX idx_checks_business_date ON checks(business_date, status);
