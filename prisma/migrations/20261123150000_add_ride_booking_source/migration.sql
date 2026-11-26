-- AlterTable: إضافة مصدر إنشاء الحجز (app | whatsapp) لضبط مشاركة موقع العميل الحي
ALTER TABLE `Ride` ADD COLUMN `bookingSource` VARCHAR(20) NOT NULL DEFAULT 'app';

-- CreateIndex
CREATE INDEX `Ride_bookingSource_idx` ON `Ride`(`bookingSource`);
