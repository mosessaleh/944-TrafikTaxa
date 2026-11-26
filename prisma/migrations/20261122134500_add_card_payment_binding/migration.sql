-- AlterTable: الربط الموثوق لمعرف العملية المالية (منع إعادة استخدام PaymentIntent)
ALTER TABLE `CardPayment` ADD COLUMN `paymentIntentId` VARCHAR(191) NULL,
    ADD COLUMN `rideId` INTEGER NULL,
    ADD COLUMN `invoiceId` INTEGER NULL;

-- CreateIndex
CREATE UNIQUE INDEX `CardPayment_paymentIntentId_key` ON `CardPayment`(`paymentIntentId`);

-- CreateIndex
CREATE INDEX `CardPayment_rideId_idx` ON `CardPayment`(`rideId`);
