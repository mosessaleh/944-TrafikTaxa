-- CreateTable
CREATE TABLE `RideSettlement` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `rideId` INTEGER NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING',
    `settlementKey` VARCHAR(191) NOT NULL,
    `invoiceNumberPref` VARCHAR(191) NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `lastError` VARCHAR(191) NULL,
    `nextRetryAt` DATETIME(3) NULL,
    `startedAt` DATETIME(3) NULL,
    `completedAt` DATETIME(3) NULL,
    `completedByAdminId` INTEGER NULL,
    `adminNote` VARCHAR(191) NULL,
    `closedByAdmin` BOOLEAN NOT NULL DEFAULT false,
    `closedByAdminId` INTEGER NULL,
    `closeReason` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `RideSettlement_rideId_key`(`rideId`),
    UNIQUE INDEX `RideSettlement_settlementKey_key`(`settlementKey`),
    INDEX `RideSettlement_status_nextRetryAt_idx`(`status`, `nextRetryAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `RideSettlement` ADD CONSTRAINT `RideSettlement_rideId_fkey` FOREIGN KEY (`rideId`) REFERENCES `Ride`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
