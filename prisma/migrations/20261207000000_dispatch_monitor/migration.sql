-- Dispatch monitor: track when a ride was sent to a driver

ALTER TABLE `Ride` ADD COLUMN `dispatchedAt` DATETIME(3) NULL;
