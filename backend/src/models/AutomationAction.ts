import { DataTypes, Model, Optional } from "sequelize";
import sequelize from "../config/database";
import User from "./User";

export type ActionTrigger = "manual" | "save_success" | "subscription_new";

export interface AutomationActionAttributes {
  id: number;
  userId: string;
  name: string;
  description: string;
  enabled: boolean;
  method: string;
  url: string;
  contentType: "json" | "form" | "text";
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  body: string;
  delaySeconds: number;
  retryCount: number;
  retryDelaySeconds: number;
  trigger: ActionTrigger;
  kind: "http" | "taosync";
}

type Creation = Optional<AutomationActionAttributes, "id" | "description" | "enabled" | "method" | "contentType" | "headers" | "queryParams" | "body" | "delaySeconds" | "retryCount" | "retryDelaySeconds" | "trigger" | "kind">;

class AutomationAction extends Model<AutomationActionAttributes, Creation> implements AutomationActionAttributes {
  declare id: number;
  declare userId: string;
  declare name: string;
  declare description: string;
  declare enabled: boolean;
  declare method: string;
  declare url: string;
  declare contentType: "json" | "form" | "text";
  declare headers: Record<string, string>;
  declare queryParams: Record<string, string>;
  declare body: string;
  declare delaySeconds: number;
  declare retryCount: number;
  declare retryDelaySeconds: number;
  declare trigger: ActionTrigger;
  declare kind: "http" | "taosync";
}

AutomationAction.init({
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.UUID, allowNull: false, references: { model: User, key: "userId" }, onDelete: "CASCADE" },
  name: { type: DataTypes.STRING, allowNull: false },
  description: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
  enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  method: { type: DataTypes.STRING, allowNull: false, defaultValue: "POST" },
  url: { type: DataTypes.TEXT, allowNull: false },
  contentType: { type: DataTypes.STRING, allowNull: false, defaultValue: "json" },
  headers: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
  queryParams: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
  body: { type: DataTypes.TEXT, allowNull: false, defaultValue: "{}" },
  delaySeconds: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  retryCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  retryDelaySeconds: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 3 },
  trigger: { type: DataTypes.STRING, allowNull: false, defaultValue: "manual" },
  kind: { type: DataTypes.STRING, allowNull: false, defaultValue: "http" },
}, { sequelize, modelName: "AutomationAction", tableName: "automation_actions" });

User.hasMany(AutomationAction, { foreignKey: "userId", as: "actions" });
AutomationAction.belongsTo(User, { foreignKey: "userId", as: "user" });

export default AutomationAction;
