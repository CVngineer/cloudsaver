import { DataTypes, Model, Optional } from "sequelize";
import sequelize from "../config/database";
import QuarkSubscription from "./QuarkSubscription";
import User from "./User";

export type SubscriptionRunTrigger = "manual" | "scheduled";
export type SubscriptionRunStatus = "success" | "no_change" | "failed" | "hook_failed";
export type SubscriptionActionStatus = "not_configured" | "not_triggered" | "success" | "failed";

export interface QuarkSubscriptionLogAttributes {
  id: number;
  subscriptionId: number;
  userId: string;
  subscriptionName: string;
  trigger: SubscriptionRunTrigger;
  status: SubscriptionRunStatus;
  addedCount: number;
  files: string[];
  actionTriggered: boolean;
  actionName: string | null;
  actionStatus: SubscriptionActionStatus;
  actionError: string;
  error: string;
  createdAt: Date;
}

type Creation = Optional<QuarkSubscriptionLogAttributes, "id" | "addedCount" | "files" | "actionTriggered" | "actionName" | "actionStatus" | "actionError" | "error" | "createdAt">;

class QuarkSubscriptionLog extends Model<QuarkSubscriptionLogAttributes, Creation> implements QuarkSubscriptionLogAttributes {
  declare id: number;
  declare subscriptionId: number;
  declare userId: string;
  declare subscriptionName: string;
  declare trigger: SubscriptionRunTrigger;
  declare status: SubscriptionRunStatus;
  declare addedCount: number;
  declare files: string[];
  declare actionTriggered: boolean;
  declare actionName: string | null;
  declare actionStatus: SubscriptionActionStatus;
  declare actionError: string;
  declare error: string;
  declare createdAt: Date;
}

QuarkSubscriptionLog.init({
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  subscriptionId: { type: DataTypes.INTEGER, allowNull: false, references: { model: QuarkSubscription, key: "id" }, onDelete: "CASCADE" },
  userId: { type: DataTypes.UUID, allowNull: false, references: { model: User, key: "userId" }, onDelete: "CASCADE" },
  subscriptionName: { type: DataTypes.STRING, allowNull: false },
  trigger: { type: DataTypes.STRING, allowNull: false },
  status: { type: DataTypes.STRING, allowNull: false },
  addedCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  files: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
  actionTriggered: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  actionName: { type: DataTypes.STRING, allowNull: true },
  actionStatus: { type: DataTypes.STRING, allowNull: false, defaultValue: "not_configured" },
  actionError: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
  error: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
  createdAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { sequelize, modelName: "QuarkSubscriptionLog", tableName: "quark_subscription_logs", timestamps: false });

QuarkSubscription.hasMany(QuarkSubscriptionLog, { foreignKey: "subscriptionId", as: "runLogs", onDelete: "CASCADE" });
QuarkSubscriptionLog.belongsTo(QuarkSubscription, { foreignKey: "subscriptionId", as: "subscription" });

export default QuarkSubscriptionLog;
