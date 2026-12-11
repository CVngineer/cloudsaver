import { DataTypes, Model, Optional } from "sequelize";
import sequelize from "../config/database";
import AutomationAction from "./AutomationAction";

interface Attributes {
  id: number;
  actionId: number;
  userId: string;
  trigger: string;
  status: "success" | "failed";
  request: string;
  response: string;
  error: string;
  createdAt?: Date;
}

type Creation = Optional<Attributes, "id" | "request" | "response" | "error">;

class ActionLog extends Model<Attributes, Creation> implements Attributes {
  declare id: number;
  declare actionId: number;
  declare userId: string;
  declare trigger: string;
  declare status: "success" | "failed";
  declare request: string;
  declare response: string;
  declare error: string;
  declare createdAt: Date;
}

ActionLog.init({
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  actionId: { type: DataTypes.INTEGER, allowNull: false, references: { model: AutomationAction, key: "id" }, onDelete: "CASCADE" },
  userId: { type: DataTypes.UUID, allowNull: false },
  trigger: { type: DataTypes.STRING, allowNull: false },
  status: { type: DataTypes.STRING, allowNull: false },
  request: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
  response: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
  error: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
}, { sequelize, modelName: "ActionLog", tableName: "action_logs", updatedAt: false });

AutomationAction.hasMany(ActionLog, { foreignKey: "actionId", as: "logs" });
ActionLog.belongsTo(AutomationAction, { foreignKey: "actionId", as: "action" });

export default ActionLog;
