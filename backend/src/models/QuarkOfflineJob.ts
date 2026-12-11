import { DataTypes, Model, Optional } from "sequelize";
import sequelize from "../config/database";
import User from "./User";

export type OfflineJobStatus = "submitting" | "queued" | "downloading" | "completed" | "failed" | "cancelled" | "submission_unknown";
export type OfflineActionStatus = "none" | "pending" | "running" | "succeeded" | "failed" | "uncertain";
interface Attributes {
  id: string; userId: string; idempotencyKey: string; requestHash: string;
  infoHash: string; title: string; targetFolderId: string; selectedFileCount: number;
  status: OfflineJobStatus; progress: number; providerTaskId: string | null;
  savedFileIds: string[]; actionId: number | null; actionStatus: OfflineActionStatus;
  nextPollAt: Date; createdAt?: Date; updatedAt?: Date;
}
type Creation = Optional<Attributes, "providerTaskId" | "savedFileIds" | "progress" | "actionId" | "actionStatus" | "nextPollAt">;
class QuarkOfflineJob extends Model<Attributes, Creation> implements Attributes {
  declare id: string; declare userId: string; declare idempotencyKey: string; declare requestHash: string;
  declare infoHash: string; declare title: string; declare targetFolderId: string; declare selectedFileCount: number;
  declare status: OfflineJobStatus; declare progress: number; declare providerTaskId: string | null;
  declare savedFileIds: string[]; declare actionId: number | null; declare actionStatus: OfflineActionStatus;
  declare nextPollAt: Date; declare createdAt: Date; declare updatedAt: Date;
}
QuarkOfflineJob.init({
  id: { type: DataTypes.UUID, primaryKey: true },
  userId: { type: DataTypes.UUID, allowNull: false, references: { model: User, key: "userId" }, onDelete: "CASCADE" },
  idempotencyKey: { type: DataTypes.UUID, allowNull: false },
  requestHash: { type: DataTypes.STRING(64), allowNull: false },
  infoHash: { type: DataTypes.STRING(40), allowNull: false },
  title: { type: DataTypes.TEXT, allowNull: false },
  targetFolderId: { type: DataTypes.STRING, allowNull: false },
  selectedFileCount: { type: DataTypes.INTEGER, allowNull: false },
  status: { type: DataTypes.STRING, allowNull: false },
  progress: { type: DataTypes.FLOAT, allowNull: false, defaultValue: 0 },
  providerTaskId: { type: DataTypes.STRING, allowNull: true },
  savedFileIds: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
  actionId: { type: DataTypes.INTEGER, allowNull: true },
  actionStatus: { type: DataTypes.STRING, allowNull: false, defaultValue: "none" },
  nextPollAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { sequelize, modelName: "QuarkOfflineJob", tableName: "quark_offline_jobs",
  // SQLite alter can turn a composite unique index into UNIQUE on each column.
  // This table uses the scoped, data-preserving startup migration instead.
  hooks: { beforeSync(options) { options.alter = false; } },
  indexes: [{ unique: true, fields: ["userId", "idempotencyKey"] }, { fields: ["status", "nextPollAt"] }] });
export default QuarkOfflineJob;
