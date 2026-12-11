import { DataTypes, Model, Optional } from "sequelize";
import sequelize from "../config/database";
import User from "./User";
import { defaultSourceProtection, type SubscriptionSourceProtection, type SubscriptionSourceHealth } from "../utils/subscriptionSources";

export interface QuarkSubscriptionAttributes {
  id: number;
  userId: string;
  name: string;
  shareUrl: string;
  receiveCode: string;
  sourceFolderId: string;
  sourceFolderName: string;
  nameRegex: string;
  savePathId: string;
  savePathName: string;
  enabled: boolean;
  intervalMinutes: number;
  runAt: string;
  runWeek: string;
  endDate: string;
  updateSubdir: boolean;
  knownFileIds: string[];
  policy: "all_new" | "latest_episode" | "after_episode" | "since_scan";
  startEpisode: number;
  episodeCursor: number;
  knownFileVersions: Record<string, string>;
  lastSuccessfulScanAt?: Date | null;
  actionId?: number | null;
  taosyncJobId?: number;
  lastRunAt?: Date;
  nextRunAt?: Date;
  status: string;
  lastError: string;
  sourceProtection: SubscriptionSourceProtection;
  sourceHealth: SubscriptionSourceHealth;
}

type Creation = Optional<QuarkSubscriptionAttributes, "id" | "receiveCode" | "sourceFolderId" | "sourceFolderName" | "nameRegex" | "savePathName" | "enabled" | "intervalMinutes" | "runAt" | "runWeek" | "endDate" | "updateSubdir" | "knownFileIds" | "actionId" | "taosyncJobId" | "lastRunAt" | "nextRunAt" | "status" | "lastError" | "policy" | "startEpisode" | "episodeCursor" | "knownFileVersions" | "lastSuccessfulScanAt" | "sourceProtection" | "sourceHealth">;

class QuarkSubscription extends Model<QuarkSubscriptionAttributes, Creation> implements QuarkSubscriptionAttributes {
  declare id: number; declare userId: string; declare name: string; declare shareUrl: string; declare receiveCode: string;
  declare savePathId: string; declare savePathName: string; declare enabled: boolean; declare intervalMinutes: number;
  declare runAt: string; declare runWeek: string; declare endDate: string; declare updateSubdir: boolean; declare knownFileIds: string[];
  declare sourceFolderId: string; declare sourceFolderName: string; declare nameRegex: string;
  declare policy: QuarkSubscriptionAttributes["policy"]; declare startEpisode: number; declare episodeCursor: number;
  declare knownFileVersions: Record<string, string>; declare lastSuccessfulScanAt?: Date | null;
  declare sourceProtection: SubscriptionSourceProtection; declare sourceHealth: SubscriptionSourceHealth;
  declare actionId?: number | null; declare taosyncJobId?: number; declare lastRunAt?: Date; declare nextRunAt?: Date; declare status: string; declare lastError: string;
}

QuarkSubscription.init({
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.UUID, allowNull: false, references: { model: User, key: "userId" }, onDelete: "CASCADE" },
  name: { type: DataTypes.STRING, allowNull: false },
  shareUrl: { type: DataTypes.TEXT, allowNull: false },
  receiveCode: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
  sourceFolderId: { type: DataTypes.STRING, allowNull: false, defaultValue: "0" },
  sourceFolderName: { type: DataTypes.STRING, allowNull: false, defaultValue: "根目录" },
  nameRegex: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
  savePathId: { type: DataTypes.STRING, allowNull: false, defaultValue: "0" },
  savePathName: { type: DataTypes.STRING, allowNull: false, defaultValue: "根目录" },
  enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  intervalMinutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 60 },
  runAt: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
  runWeek: { type: DataTypes.STRING, allowNull: false, defaultValue: "*" },
  endDate: { type: DataTypes.STRING, allowNull: false, defaultValue: "" },
  updateSubdir: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  knownFileIds: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
  policy: { type: DataTypes.STRING, allowNull: false, defaultValue: "all_new" },
  startEpisode: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  episodeCursor: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  knownFileVersions: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
  lastSuccessfulScanAt: { type: DataTypes.DATE, allowNull: true },
  actionId: { type: DataTypes.INTEGER, allowNull: true },
  taosyncJobId: { type: DataTypes.INTEGER, allowNull: true },
  lastRunAt: { type: DataTypes.DATE, allowNull: true },
  nextRunAt: { type: DataTypes.DATE, allowNull: true },
  status: { type: DataTypes.STRING, allowNull: false, defaultValue: "idle" },
  lastError: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
  sourceProtection: { type: DataTypes.JSON, allowNull: false, defaultValue: defaultSourceProtection() },
  sourceHealth: { type: DataTypes.JSON, allowNull: false, defaultValue: { sources: [] } },
}, { sequelize, modelName: "QuarkSubscription", tableName: "quark_subscriptions" });

User.hasMany(QuarkSubscription, { foreignKey: "userId", as: "subscriptions" });
QuarkSubscription.belongsTo(User, { foreignKey: "userId", as: "user" });

export default QuarkSubscription;
