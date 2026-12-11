import { DataTypes, Model, Optional } from "sequelize";
import sequelize from "../config/database";

export interface GlobalSettingAttributes {
  id: number;
  httpProxyHost: string;
  httpProxyPort: number;
  isProxyEnabled: boolean;
  CommonUserCode: number;
  AdminUserCode: number;
  pansouBaseUrl: string;
  pansouToken: string;
  isPansouEnabled: boolean;
  pansouAutoCheck: boolean;
  pansouCheckTimeout: number;
  pansouCheckBatchSize: number;
  pansouSearchOptions: Record<string, unknown>;
  pansouDisplayFields: string[];
  tmdbApiKey: string;
  cloud115Cookie: string;
  quarkCookie: string;
}

interface GlobalSettingCreationAttributes extends Optional<GlobalSettingAttributes, "id"> {}

class GlobalSetting
  extends Model<GlobalSettingAttributes, GlobalSettingCreationAttributes>
  implements GlobalSettingAttributes
{
  public id!: number;
  public httpProxyHost!: string;
  public httpProxyPort!: number;
  public isProxyEnabled!: boolean;
  public CommonUserCode!: number;
  public AdminUserCode!: number;
  public pansouBaseUrl!: string;
  public pansouToken!: string;
  public isPansouEnabled!: boolean;
  public pansouAutoCheck!: boolean;
  public pansouCheckTimeout!: number;
  public pansouCheckBatchSize!: number;
  public pansouSearchOptions!: Record<string, unknown>;
  public pansouDisplayFields!: string[];
  public tmdbApiKey!: string;
  public cloud115Cookie!: string;
  public quarkCookie!: string;
}

GlobalSetting.init(
  {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    httpProxyHost: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "127.0.0.1",
    },
    httpProxyPort: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 7890,
    },
    isProxyEnabled: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: true,
    },
    CommonUserCode: {
      type: DataTypes.INTEGER,
      allowNull: true,
      defaultValue: 9527,
    },
    AdminUserCode: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 230713,
    },
    pansouBaseUrl: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "",
    },
    pansouToken: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: "",
    },
    isPansouEnabled: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    pansouAutoCheck: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    pansouCheckTimeout: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 10000,
    },
    pansouCheckBatchSize: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 64,
    },
    pansouSearchOptions: {
      type: DataTypes.JSON,
      allowNull: false,
      defaultValue: { enabled: ["res"], res: "merge" },
    },
    pansouDisplayFields: {
      type: DataTypes.JSON,
      allowNull: false,
      defaultValue: ["note", "source", "datetime", "tags", "password", "link_datetime", "work_title"],
    },
    tmdbApiKey: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
    cloud115Cookie: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
    quarkCookie: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
  },
  {
    sequelize,
    modelName: "GlobalSetting",
    tableName: "global_settings",
  }
);

export default GlobalSetting;
