/* Generated from protocol/openwrangler.v5.schema.json. Do not edit. */

/**
 * Runtime transport contract for Open Wrangler protocol v5.
 */
export type OpenWranglerTransportMessage =
  RuntimeRequestEnvelope | RuntimeResponseEnvelope | RRuntimeRequestEnvelope | RRuntimeResponseEnvelope;
export type ProtocolVersion = 5;
export type RequestPriority = "interactive" | "background";
export type OpenWranglerRequest =
  | InitializeRequest
  | OpenSessionRequest
  | PageRequest
  | SummaryRequest
  | DatasetStatsRequest
  | ValuesRequest
  | ColumnPairAnalysisRequest
  | ScanDataHealthRequest
  | FindRequest
  | DescribeLookupFileRequest
  | PreviewStepRequest
  | InspectStepRequest
  | ApplyDraftRequest
  | DiscardDraftRequest
  | UndoStepRequest
  | RedoStepRequest
  | ExportDataRequest
  | GenerateRunnableScriptRequest
  | CloseSessionRequest
  | CancelRequest;
export type DuckDBConnectionSource =
  | {
      kind: "variable";
      name: string;
    }
  | {
      kind: "default";
    };
export type DataBackend = "polars" | "duckdb" | "pandas" | "r";
/**
 * Native R cleaning library, independent of frame class. R open requests may omit it to select base; confirmed R metadata must include it. Other backends forbid it.
 */
export type RLibrary = "base" | "dplyr" | "data.table" | "collapse";
export type SessionMode = "viewing" | "editing";
export type PageRequest = SessionRequestBase & {
  kind: "getPage";
  sessionId: string;
  revision: number;
  viewRequestId: string;
  offset: number;
  limit: number;
  columnOffset: number;
  columnLimit: number;
  filterModel: FilterModel;
};
export type ColumnType =
  | "string"
  | "integer"
  | "float"
  | "decimal"
  | "boolean"
  | "datetime"
  | "date"
  | "duration"
  | "binary"
  | "list"
  | "struct"
  | "unknown";
export type TransformStep =
  | SortRowsTransformStep
  | FilterRowsTransformStep
  | DropMissingRowsTransformStep
  | FillMissingValuesTransformStep
  | DropDuplicatesTransformStep
  | MarkDuplicatesTransformStep
  | SelectColumnsTransformStep
  | DropColumnsTransformStep
  | RenameColumnTransformStep
  | CloneColumnTransformStep
  | ExtractStructFieldsTransformStep
  | ExplodeListTransformStep
  | CastColumnTransformStep
  | FormulaTransformStep
  | ConditionalColumnTransformStep
  | ExpressionTransformStep
  | TextLengthTransformStep
  | OneHotEncodeTransformStep
  | MultiLabelBinarizeTransformStep
  | FindReplaceTransformStep
  | ReplaceMatchesTransformStep
  | StripTextTransformStep
  | SplitTextTransformStep
  | SplitTextColumnsTransformStep
  | ExtractRegexGroupTransformStep
  | CapitalizeTextTransformStep
  | LowerTextTransformStep
  | UpperTextTransformStep
  | DenseRankTransformStep
  | MinMaxScaleTransformStep
  | RoundNumberTransformStep
  | FloorNumberTransformStep
  | CeilNumberTransformStep
  | FormatDatetimeTransformStep
  | PivotLongerTransformStep
  | PivotWiderTransformStep
  | LookupColumnsTransformStep
  | GroupByTransformStep
  | ByExampleTransformStep
  | CustomCodeTransformStep
  | SliceRowsTransformStep
  | CombineColumnsTransformStep
  | AppendFileTransformStep
  | JoinTablesTransformStep
  | ExtractDatetimePartTransformStep
  | TruncateDatetimeTransformStep
  | DateDiffTransformStep
  | DateAddTransformStep
  | ConvertTimezoneTransformStep
  | WindowFunctionTransformStep
  | BinColumnTransformStep
  | SqlQueryTransformStep;
export type SortRowsTransformStep = TransformStepTemplate & {
  kind: "sortRows";
  params: SortRowsParams;
  [k: string]: unknown;
};
export type OperationKind =
  | "sortRows"
  | "filterRows"
  | "dropMissingRows"
  | "fillMissingValues"
  | "dropDuplicates"
  | "markDuplicates"
  | "selectColumns"
  | "dropColumns"
  | "renameColumn"
  | "cloneColumn"
  | "extractStructFields"
  | "explodeList"
  | "castColumn"
  | "formula"
  | "conditionalColumn"
  | "expression"
  | "textLength"
  | "oneHotEncode"
  | "multiLabelBinarize"
  | "findReplace"
  | "replaceMatches"
  | "stripText"
  | "splitText"
  | "splitTextColumns"
  | "extractRegexGroup"
  | "capitalizeText"
  | "lowerText"
  | "upperText"
  | "denseRank"
  | "minMaxScale"
  | "roundNumber"
  | "floorNumber"
  | "ceilNumber"
  | "formatDatetime"
  | "pivotLonger"
  | "pivotWider"
  | "lookupColumns"
  | "groupBy"
  | "byExample"
  | "customCode"
  | "sliceRows"
  | "combineColumns"
  | "appendFile"
  | "joinTables"
  | "extractDatetimePart"
  | "truncateDatetime"
  | "dateDiff"
  | "dateAdd"
  | "convertTimezone"
  | "windowFunction"
  | "binColumn"
  | "sqlQuery";
export type FilterRowsTransformStep = TransformStepTemplate & {
  kind: "filterRows";
  params: FilterRowsParams;
  [k: string]: unknown;
};
export type DropMissingRowsTransformStep = TransformStepTemplate & {
  kind: "dropMissingRows";
  params: DropMissingRowsParams;
  [k: string]: unknown;
};
export type FillMissingValuesTransformStep = TransformStepTemplate & {
  kind: "fillMissingValues";
  params: FillMissingParams;
  [k: string]: unknown;
};
export type FillMissingParams = {
  column?: ColumnReference1;
  columns?: BulkColumnReferenceArray;
  replacement: FillMissingReplacement;
} & FillMissingParams1;
/**
 * @minItems 1
 * @maxItems 64
 */
export type BulkColumnReferenceArray = [ColumnReference, ...ColumnReference[]];
export type FillMissingReplacement =
  | {
      kind: "median";
    }
  | {
      kind: "mean";
    }
  | {
      kind: "mostFrequent";
    }
  | {
      kind: "fallbackColumns";
      columns: FillMissingFallbackColumnReferenceArray;
    }
  | {
      kind: "directional";
      direction: "forward" | "backward";
      /**
       * @minItems 1
       */
      orderBy: [TransformSortRule, ...TransformSortRule[]];
      maxGap?: number;
    }
  | {
      kind: "groupedStatistic";
      statistic: "median" | "mean" | "mostFrequent";
      keys: NonEmptyColumnReferenceArray;
    }
  | {
      kind: "linearInterpolation";
      coordinate: ColumnReference;
      maxGap?: number;
    }
  | {
      kind: "string";
      value: string;
    }
  | {
      kind: "integer";
      value: string;
    }
  | {
      kind: "float";
      value: string;
    }
  | {
      kind: "decimal";
      value: string;
    }
  | {
      kind: "boolean";
      value: boolean;
    }
  | {
      kind: "date";
      value: string;
    }
  | {
      kind: "datetime";
      value: string;
    };
/**
 * Ordered fallback columns for a same-row fill. Earlier columns have higher priority.
 *
 * @minItems 1
 * @maxItems 64
 */
export type FillMissingFallbackColumnReferenceArray = [ColumnReference, ...ColumnReference[]];
/**
 * @minItems 1
 */
export type NonEmptyColumnReferenceArray = [ColumnReference, ...ColumnReference[]];
export type FillMissingParams1 = {
  [k: string]: unknown;
};
export type DropDuplicatesTransformStep = TransformStepTemplate & {
  kind: "dropDuplicates";
  params: DropDuplicatesParams;
  [k: string]: unknown;
};
export type MarkDuplicatesTransformStep = TransformStepTemplate & {
  kind: "markDuplicates";
  params: MarkDuplicatesParams;
  [k: string]: unknown;
};
export type SelectColumnsTransformStep = TransformStepTemplate & {
  kind: "selectColumns";
  params: ColumnsParams;
  [k: string]: unknown;
};
export type DropColumnsTransformStep = TransformStepTemplate & {
  kind: "dropColumns";
  params: ColumnsParams;
  [k: string]: unknown;
};
export type RenameColumnTransformStep = TransformStepTemplate & {
  kind: "renameColumn";
  params: RenameColumnParams;
  [k: string]: unknown;
};
export type CloneColumnTransformStep = TransformStepTemplate & {
  kind: "cloneColumn";
  params: RenameColumnParams;
  [k: string]: unknown;
};
export type ExtractStructFieldsTransformStep = TransformStepTemplate & {
  kind: "extractStructFields";
  params: ExtractStructFieldsParams;
  [k: string]: unknown;
};
/**
 * An exact nonempty Unicode name of at most 1024 UTF-8 bytes, without NUL, CR or LF. Whitespace, punctuation and case are literal.
 */
export type ExtractStructFieldName = string;
export type ExplodeListTransformStep = TransformStepTemplate & {
  kind: "explodeList";
  params: ExplodeListParams;
  [k: string]: unknown;
};
export type CastColumnTransformStep = TransformStepTemplate & {
  kind: "castColumn";
  params: CastColumnParams;
  [k: string]: unknown;
};
export type CastColumnParams = {
  column?: ColumnReference2;
  columns?: BulkColumnReferenceArray;
  dtype: "string" | "integer" | "float" | "boolean" | "date" | "datetime";
  /**
   * Exact text date layout for a datetime target. Invalid or unrepresentable dates become missing; valid dates become midnight.
   */
  inputFormat?: "DD/MM/YYYY" | "MM/DD/YYYY" | "YYYY-MM-DD";
} & CastColumnParams1;
export type CastColumnParams1 = {
  [k: string]: unknown;
};
export type FormulaTransformStep = TransformStepTemplate & {
  kind: "formula";
  params: FormulaParams;
  [k: string]: unknown;
};
export type FormulaParams = {
  [k: string]: unknown;
} & {
  leftColumn: ColumnReference;
  operator?: FormulaOperator;
  newColumn: string;
  rightColumn?: ColumnReference;
  value?: FormulaLiteral;
  /**
   * @minItems 1
   * @maxItems 8
   */
  terms?:
    | [FormulaTerm]
    | [FormulaTerm, FormulaTerm]
    | [FormulaTerm, FormulaTerm, FormulaTerm]
    | [FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm]
    | [FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm]
    | [FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm]
    | [FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm]
    | [FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm, FormulaTerm];
};
export type FormulaOperator = "add" | "subtract" | "multiply" | "divide" | "modulo" | "power";
/**
 * A finite legacy number or a canonical exact integer string with at most 309 digits whose numeric conversion remains finite. Native engine capacity limits still apply.
 */
export type FormulaLiteral = number | string;
export type FormulaTerm =
  | {
      operator: FormulaOperator;
      rightColumn: ColumnReference;
    }
  | {
      operator: FormulaOperator;
      value: FormulaLiteral;
    };
export type ConditionalColumnTransformStep = TransformStepTemplate & {
  kind: "conditionalColumn";
  params: ConditionalColumnParams;
  [k: string]: unknown;
};
export type ConditionalColumnParams = {
  [k: string]: unknown;
} & {
  column: ColumnReference;
  columnType: ColumnType;
  predicate: PredicateFilter;
  newColumn: string;
  resultType: "string" | "boolean";
  trueValue: string | boolean | null;
  falseValue: string | boolean | null;
  missingValue: string | boolean | null;
};
export type ExpressionTransformStep = TransformStepTemplate & {
  kind: "expression";
  params: ExpressionParams;
  [k: string]: unknown;
};
export type ExpressionNode =
  | ExpressionColumnNode
  | ExpressionLiteralNode
  | ExpressionBinaryNode
  | ExpressionCallNode
  | ExpressionConditionNode
  | ExpressionLogicNode
  | ExpressionCaseNode;
export type TextLengthTransformStep = TransformStepTemplate & {
  kind: "textLength";
  params: ColumnOutputParams;
  [k: string]: unknown;
};
export type OneHotEncodeTransformStep = TransformStepTemplate & {
  kind: "oneHotEncode";
  params: OneHotEncodeParams;
  [k: string]: unknown;
};
export type MultiLabelBinarizeTransformStep = TransformStepTemplate & {
  kind: "multiLabelBinarize";
  params: MultiLabelBinarizeParams;
  [k: string]: unknown;
};
export type FindReplaceTransformStep = TransformStepTemplate & {
  kind: "findReplace";
  params: FindReplaceParams;
  [k: string]: unknown;
};
export type ReplaceMatchesTransformStep = TransformStepTemplate & {
  kind: "replaceMatches";
  params: ReplaceMatchesParams;
  [k: string]: unknown;
};
export type StripTextTransformStep = TransformStepTemplate & {
  kind: "stripText";
  params: StripTextParams;
  [k: string]: unknown;
};
export type StripTextParams = {
  [k: string]: unknown;
} & {
  column?: ColumnReference3;
  columns?: BulkColumnReferenceArray;
  characters?: string | null;
  newColumn?: string;
} & StripTextParams1;
export type StripTextParams1 = {
  [k: string]: unknown;
};
export type SplitTextTransformStep = TransformStepTemplate & {
  kind: "splitText";
  params: SplitTextParams;
  [k: string]: unknown;
};
export type SplitTextColumnsTransformStep = TransformStepTemplate & {
  kind: "splitTextColumns";
  params: SplitTextColumnsParams;
  [k: string]: unknown;
};
export type ExtractRegexGroupTransformStep = TransformStepTemplate & {
  kind: "extractRegexGroup";
  params: ExtractRegexGroupParams;
  [k: string]: unknown;
};
export type CapitalizeTextTransformStep = TransformStepTemplate & {
  kind: "capitalizeText";
  params: ColumnListOptionalOutputParams;
  [k: string]: unknown;
};
export type ColumnListOptionalOutputParams = {
  [k: string]: unknown;
} & {
  column?: ColumnReference4;
  columns?: BulkColumnReferenceArray;
  newColumn?: string;
} & ColumnListOptionalOutputParams1;
export type ColumnListOptionalOutputParams1 = {
  [k: string]: unknown;
};
export type LowerTextTransformStep = TransformStepTemplate & {
  kind: "lowerText";
  params: ColumnListOptionalOutputParams;
  [k: string]: unknown;
};
export type UpperTextTransformStep = TransformStepTemplate & {
  kind: "upperText";
  params: ColumnListOptionalOutputParams;
  [k: string]: unknown;
};
export type DenseRankTransformStep = TransformStepTemplate & {
  kind: "denseRank";
  params: DenseRankParams;
  [k: string]: unknown;
};
export type MinMaxScaleTransformStep = TransformStepTemplate & {
  kind: "minMaxScale";
  params: ColumnOptionalOutputParams;
  [k: string]: unknown;
};
export type RoundNumberTransformStep = TransformStepTemplate & {
  kind: "roundNumber";
  params: RoundNumberParams;
  [k: string]: unknown;
};
export type RoundNumberParams = {
  [k: string]: unknown;
} & {
  column?: ColumnReference5;
  columns?: BulkColumnReferenceArray;
  decimals?: number;
  newColumn?: string;
} & RoundNumberParams1;
export type RoundNumberParams1 = {
  [k: string]: unknown;
};
export type FloorNumberTransformStep = TransformStepTemplate & {
  kind: "floorNumber";
  params: ColumnOptionalOutputParams;
  [k: string]: unknown;
};
export type CeilNumberTransformStep = TransformStepTemplate & {
  kind: "ceilNumber";
  params: ColumnOptionalOutputParams;
  [k: string]: unknown;
};
export type FormatDatetimeTransformStep = TransformStepTemplate & {
  kind: "formatDatetime";
  params: FormatDatetimeParams;
  [k: string]: unknown;
};
export type PivotLongerTransformStep = TransformStepTemplate & {
  kind: "pivotLonger";
  params: PivotLongerParams;
  [k: string]: unknown;
};
export type PivotWiderTransformStep = TransformStepTemplate & {
  kind: "pivotWider";
  params: PivotWiderParams;
  [k: string]: unknown;
};
export type TypedCellKind =
  | "null"
  | "nan"
  | "infinity"
  | "boolean"
  | "number"
  | "integer"
  | "string"
  | "decimal"
  | "datetime"
  | "date"
  | "duration"
  | "binary"
  | "list"
  | "struct"
  | "unknown";
export type LookupColumnsTransformStep = TransformStepTemplate & {
  kind: "lookupColumns";
  params: LookupColumnsParams;
  [k: string]: unknown;
};
/**
 * An exact column name of at most 1024 UTF-8 bytes, without NUL, CR or LF.
 */
export type LookupColumnName = string;
export type GroupByTransformStep = TransformStepTemplate & {
  kind: "groupBy";
  params: GroupByParams;
  [k: string]: unknown;
};
export type ByExampleTransformStep = TransformStepTemplate & {
  kind: "byExample";
  params: ByExampleParams;
  [k: string]: unknown;
};
export type JsonScalar = string | boolean | null | number;
export type ByExampleProgram =
  | {
      kind: "column";
      column: ColumnReference;
    }
  | {
      kind: "literal";
      value: JsonScalar;
    }
  | {
      kind: "slice";
      input: ByExampleProgram;
      start: number;
      stop?: number | null;
    }
  | {
      kind: "split";
      input: ByExampleProgram;
      delimiter: string;
      index: number;
    }
  | {
      kind: "concat";
      /**
       * @minItems 1
       * @maxItems 64
       */
      parts: [ByExampleProgram, ...ByExampleProgram[]];
    }
  | {
      kind: "regexExtract";
      input: ByExampleProgram;
      pattern: string;
      group: number;
    }
  | {
      kind: "regexReplace";
      input: ByExampleProgram;
      pattern: string;
      replacement: string;
    }
  | {
      kind: "case";
      style: "lower" | "upper" | "capitalize";
      input: ByExampleProgram;
    }
  | {
      kind: "datetimeFormat";
      input: ByExampleProgram;
      inputFormat: string;
      outputFormat: string;
    }
  | {
      kind: "arithmetic";
      left: ByExampleProgram;
      operator: "add" | "subtract" | "multiply" | "divide";
      right: ByExampleProgram;
    };
export type CustomCodeTransformStep = TransformStepTemplate & {
  kind: "customCode";
  params: CustomCodeParams;
  [k: string]: unknown;
};
export type SliceRowsTransformStep = TransformStepTemplate & {
  kind: "sliceRows";
  params: SliceRowsParams;
  [k: string]: unknown;
};
export type CombineColumnsTransformStep = TransformStepTemplate & {
  kind: "combineColumns";
  params: CombineColumnsParams;
  [k: string]: unknown;
};
export type AppendFileTransformStep = TransformStepTemplate & {
  kind: "appendFile";
  params: AppendFileParams;
  [k: string]: unknown;
};
export type JoinTablesTransformStep = TransformStepTemplate & {
  kind: "joinTables";
  params: JoinTablesParams;
  [k: string]: unknown;
};
/**
 * Inner keeps matched pairs, left keeps unmatched left rows, right keeps unmatched right rows, full keeps both, and semi or anti keep left rows with or without a matching right key.
 */
export type JoinType = "inner" | "left" | "right" | "full" | "semi" | "anti";
export type ExtractDatetimePartTransformStep = TransformStepTemplate & {
  kind: "extractDatetimePart";
  params: ExtractDatetimePartParams;
  [k: string]: unknown;
};
export type TruncateDatetimeTransformStep = TransformStepTemplate & {
  kind: "truncateDatetime";
  params: TruncateDatetimeParams;
  [k: string]: unknown;
};
export type DateDiffTransformStep = TransformStepTemplate & {
  kind: "dateDiff";
  params: DateDiffParams;
  [k: string]: unknown;
};
export type DateAddTransformStep = TransformStepTemplate & {
  kind: "dateAdd";
  params: DateAddParams;
  [k: string]: unknown;
};
export type ConvertTimezoneTransformStep = TransformStepTemplate & {
  kind: "convertTimezone";
  params: ConvertTimezoneParams;
  [k: string]: unknown;
};
export type WindowFunctionTransformStep = TransformStepTemplate & {
  kind: "windowFunction";
  params: WindowFunctionParams;
  [k: string]: unknown;
};
export type WindowFunctionParams = {
  [k: string]: unknown;
} & {
  function:
    | "row_number"
    | "rank"
    | "dense_rank"
    | "lag"
    | "lead"
    | "cumsum"
    | "cummean"
    | "cummin"
    | "cummax"
    | "rolling_mean"
    | "rolling_sum"
    | "pct_change"
    | "percent_of_group";
  /**
   * @minItems 0
   * @maxItems 8
   */
  partitionBy:
    | []
    | [ColumnReference]
    | [ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ];
  /**
   * @minItems 0
   * @maxItems 8
   */
  orderBy:
    | []
    | [TransformSortRule]
    | [TransformSortRule, TransformSortRule]
    | [TransformSortRule, TransformSortRule, TransformSortRule]
    | [TransformSortRule, TransformSortRule, TransformSortRule, TransformSortRule]
    | [TransformSortRule, TransformSortRule, TransformSortRule, TransformSortRule, TransformSortRule]
    | [TransformSortRule, TransformSortRule, TransformSortRule, TransformSortRule, TransformSortRule, TransformSortRule]
    | [
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule
      ]
    | [
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule,
        TransformSortRule
      ];
  column?: ColumnReference;
  offset?: number;
  window?: number;
  newColumn: string;
};
export type BinColumnTransformStep = TransformStepTemplate & {
  kind: "binColumn";
  params: BinColumnParams;
  [k: string]: unknown;
};
export type BinColumnParams = {
  [k: string]: unknown;
} & {
  column: ColumnReference;
  /**
   * equalWidth uses the finite minimum and maximum, quantile uses linear interpolation, and custom uses the provided ascending thresholds.
   */
  method: "equalWidth" | "quantile" | "custom";
  newColumn: string;
  binCount?: number;
  quantile?: "quartiles" | "deciles";
  /**
   * Strictly ascending cut values. A value equal to a threshold stays in the lower bin.
   *
   * @minItems 1
   * @maxItems 64
   */
  thresholds?: [number, ...number[]];
};
export type SqlQueryTransformStep = TransformStepTemplate & {
  kind: "sqlQuery";
  params: SqlQueryParams;
  [k: string]: unknown;
};
/**
 * One format-discriminated export serialization contract.
 */
export type ExportOptions =
  CsvExportOptions | ParquetExportOptions | JsonlExportOptions | ExcelExportOptions | FeatherExportOptions;
/**
 * Explicit Pandas export treatment for the dataframe index.
 */
export type RowAxisExportPolicy = "preserve" | "omit";
/**
 * Parquet column compression codec.
 */
export type ParquetCompression = "snappy" | "zstd" | "gzip";
export type OpenWranglerResponse =
  | InitializedResponse
  | SessionOpenedResponse
  | PageResponse
  | SummaryResponse
  | DatasetStatsResponse
  | ValuesResponse
  | ColumnPairAnalysisResponse
  | DataHealthResponse
  | FindResponse
  | LookupFileDescribedResponse
  | StepPreviewResponse
  | StepInspectionResponse
  | PlanUpdatedResponse
  | DataExportedResponse
  | RunnableScriptResponse
  | SessionClosedResponse
  | ProgressResponse
  | CancelledResponse
  | ErrorResponse;
/**
 * How a dataframe's row axis is presented without exposing it as ordinary columns.
 */
export type RowAxisKind = "positional" | "index" | "multiIndex";
export type RetainedTransformStep = TransformStep & {
  [k: string]: unknown;
};
export type LiveGridPage = GridPage | UnknownTotalGridPage;
export type ColumnVisualization =
  | {
      kind: "numeric";
      bins: NumericBin[];
    }
  | {
      kind: "categorical";
      categories: ValueCount[];
      otherCount: number;
    }
  | {
      kind: "boolean";
      trueCount: number;
      falseCount: number;
    }
  | {
      kind: "datetime";
      min?: string | null;
      max?: string | null;
    };
export type ColumnPairAnalysis =
  PairNumericNumericAnalysis | PairCategoricalNumericAnalysis | PairCategoricalCategoricalAnalysis;
export type DataHealthFindingKind =
  | "mixedDateFormats"
  | "leadingTrailingWhitespace"
  | "caseInconsistency"
  | "constantColumn"
  | "nearAllNull"
  | "extremeOutliers"
  | "candidatePrimaryKey";
export type DataHealthSeverity = "info" | "warning";
export type RRuntimeRequest =
  | RListExcelSheetsRequest
  | ROpenSessionRequest
  | RGetPageRequest
  | RBeginSummaryRequest
  | RContinueSummaryRequest
  | RCloseSummaryRequest
  | RBeginDatasetStatsRequest
  | RContinueDatasetStatsRequest
  | RCloseDatasetStatsRequest
  | RGetSummaryRequest
  | RGetDatasetStatsRequest
  | RGetColumnValuesRequest
  | RDescribeLookupFileRequest
  | RFindCellsRequest
  | RPreviewStepRequest
  | RRedoStepRequest
  | RApplyDraftRequest
  | RDiscardDraftRequest
  | RUndoStepRequest
  | RInspectStepInfoRequest
  | RInspectStepPageRequest
  | RGenerateRunnableScriptRequest
  | RExportDataRequest
  | RReadDataExportRequest
  | RCloseDataExportRequest
  | RCloseSessionRequest;
export type RColumnFilterType = "string" | "integer" | "float" | "boolean" | "datetime" | "date" | "duration";
/**
 * One R viewing filter value or versioned typed selection token.
 */
export type RViewValue = string | number | boolean | null | TypedSelectionToken1;
export type RRuntimeResponse =
  | RSummaryPendingResponse
  | RSummaryCompleteResponse
  | RSummaryClosedResponse
  | RDatasetStatsPendingResponse
  | RDatasetStatsCompleteResponse
  | RDatasetStatsClosedResponse
  | RExcelSheetsResponse
  | RPageResponse
  | RClosedResponse
  | RSummaryResponse
  | RDatasetStatsResponse
  | RColumnValuesResponse
  | RLookupFileDescribedResponse
  | RCellsFoundResponse
  | RStepPreviewResponse
  | RPlanUpdatedResponse
  | RStepInspectionPageResponse
  | RStepInspectionInfoResponse
  | RRunnableScriptResponse
  | RDataExportedResponse
  | RDataExportChunkResponse
  | RDataExportClosedResponse
  | RErrorResponse;
export type RExportFormat = "csv" | "parquet" | "jsonl" | "xlsx" | "feather";
export type RDiagnosticCode =
  | "duplicate_session"
  | "invalid_request"
  | "invalid_source"
  | "missing_package"
  | "operation-output-too-large"
  | "page_too_large"
  | "profile_too_large"
  | "read_in_progress"
  | "runtime_error"
  | "redo_unavailable"
  | "stale_column"
  | "stale_revision"
  | "unknown_profile"
  | "unknown_session"
  | "unknown_variable"
  | "unsupported_operation"
  | "unsupported_frame";
/**
 * @minItems 1
 * @maxItems 10
 */
export type RDependencyRequirements =
  | [RDependencyRequirement]
  | [RDependencyRequirement, RDependencyRequirement]
  | [RDependencyRequirement, RDependencyRequirement, RDependencyRequirement]
  | [RDependencyRequirement, RDependencyRequirement, RDependencyRequirement, RDependencyRequirement]
  | [
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement
    ]
  | [
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement
    ]
  | [
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement
    ]
  | [
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement
    ]
  | [
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement
    ]
  | [
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement,
      RDependencyRequirement
    ];

export interface RuntimeRequestEnvelope {
  protocolVersion: ProtocolVersion;
  requestId: string;
  priority: RequestPriority;
  request: OpenWranglerRequest;
  confirmedView?: ConfirmedView;
}
export interface InitializeRequest {
  kind: "initialize";
}
export interface OpenSessionRequest {
  kind: "openSession";
  source: SessionSource;
  requestedSessionId?: string;
  cloneFrom?: SessionCloneSource;
  backend?: DataBackend;
  rLibrary?: RLibrary;
  mode?: SessionMode;
  pageSize: number;
  columnOffset: number;
  columnLimit: number;
}
export interface SessionSource {
  kind: "file" | "notebookVariable" | "documentVariable" | "rInteractiveVariable" | "notebookOutput";
  label: string;
  path?: string;
  uri?: string;
  variableName?: string;
  duckdbConnection?: DuckDBConnectionSource;
  importOptions?: {
    delimiter?: string;
    encoding?: string;
    quoteChar?: string;
    hasHeader?: boolean;
    /**
     * Expected record endings for readers that need an explicit setting. lf includes CRLF; omission retains native defaults.
     */
    lineEnding?: "lf" | "cr";
    sheetName?: string;
    sheetIndex?: number;
    /**
     * Exact schema name for a read-only DuckDB database table. Requires duckdbTable and excludes other import options.
     */
    duckdbSchema?: string;
    /**
     * Exact base-table name in duckdbSchema. Views are not supported.
     */
    duckdbTable?: string;
    /**
     * Exact schema name for a second read-only DuckDB table joined on matching column names. Requires duckdbJoinTable.
     */
    duckdbJoinSchema?: string;
    /**
     * Exact table or view name in duckdbJoinSchema to natural-join with duckdbSchema.duckdbTable.
     */
    duckdbJoinTable?: string;
    /**
     * Relative portable glob pattern selecting dataset files under path, such as recursive Parquet files or Hive-partitioned Parquet paths.
     */
    glob?: string;
    /**
     * Read key=value path segments as Hive partition columns for Parquet datasets. Defaults to true.
     */
    hivePartitioning?: boolean;
    /**
     * Request streaming dataset execution in lazy engines. Defaults to true.
     */
    streaming?: boolean;
    /**
     * Explicit memory cap for dataset execution. DuckDB spills to a temporary directory when needed.
     */
    memoryLimitMb?: number;
    /**
     * Exact format of an explicitly enabled read-only remote https, s3, or gs Parquet or delimited source.
     */
    remoteFormat?: "parquet" | "csv" | "tsv";
    /**
     * Bounded network timeout in milliseconds for an explicit remote source. Defaults to 30 seconds.
     */
    remoteTimeoutMs?: number;
    /**
     * Local Delta Lake or Apache Iceberg table directory format.
     */
    lakehouse?: "delta" | "iceberg";
    /**
     * Exact SQLite table or view name to open read-only.
     */
    sqliteTable?: string;
  };
}
export interface SessionCloneSource {
  sessionId: string;
  revision: number;
}
export interface SessionRequestBase {
  sessionId: string;
  revision: number;
  [k: string]: unknown;
}
export interface FilterModel {
  logic?: "and" | "or";
  filters: ColumnFilter[];
  /**
   * Ordered viewing sorts. TypeScript and Python decoders enforce that each column appears at most once; JSON Schema uniqueItems rejects identical rule objects.
   */
  sort: SortRule[];
}
export interface ColumnFilter {
  column: string;
  type: ColumnType;
  logic?: "and" | "or";
  valueFilter?: {
    kind: "values";
    selectedValues: unknown[];
    includeNulls: boolean;
    includeNaN: boolean;
    search?: string;
  };
  predicates: PredicateFilter[];
}
export interface PredicateFilter {
  kind: "predicate";
  operator:
    | "equals"
    | "notEquals"
    | "contains"
    | "startsWith"
    | "endsWith"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "between"
    | "isNull"
    | "isNotNull"
    | "isNaN"
    | "isNotNaN";
  value?: unknown;
  secondValue?: unknown;
}
export interface SortRule {
  column: string;
  direction: "asc" | "desc";
  nulls: "first" | "last";
}
export interface SummaryRequest {
  kind: "getSummary";
  sessionId: string;
  revision: number;
  viewRequestId: string;
  filterModel: FilterModel;
  /**
   * @minItems 1
   */
  columnIds?: [string, ...string[]];
}
export interface DatasetStatsRequest {
  kind: "getDatasetStats";
  sessionId: string;
  revision: number;
  viewRequestId: string;
  filterModel: FilterModel;
}
export interface ValuesRequest {
  kind: "getColumnValues";
  sessionId: string;
  revision: number;
  viewRequestId: string;
  column: string;
  filterModel: FilterModel;
  search?: string;
  limit: number;
}
export interface ColumnPairAnalysisRequest {
  kind: "getColumnPairAnalysis";
  sessionId: string;
  revision: number;
  viewRequestId: string;
  filterModel: FilterModel;
  /**
   * @minItems 2
   * @maxItems 2
   */
  columnIds: [string, string];
}
export interface ScanDataHealthRequest {
  kind: "scanDataHealth";
  sessionId: string;
  revision: number;
  viewRequestId: string;
  filterModel: FilterModel;
  /**
   * @minItems 1
   */
  columnIds?: [string, ...string[]];
}
export interface FindRequest {
  kind: "findCells";
  sessionId: string;
  revision: number;
  viewRequestId: string;
  filterModel: FilterModel;
  query: string;
  matchCase: boolean;
  wholeCell: boolean;
  direction: "next" | "previous";
  /**
   * @minItems 1
   */
  columnIds?: [string, ...string[]];
  from?: GridCell;
  includeFrom?: boolean;
  /**
   * Also report the match's zero-based row position before viewing filters and sorts.
   */
  includePosition?: boolean;
}
export interface GridCell {
  row: number;
  columnId: string;
}
export interface DescribeLookupFileRequest {
  kind: "describeLookupFile";
  sessionId: string;
  revision: number;
  file: LookupFile;
}
export interface LookupFile {
  /**
   * The absolute path of the lookup file as the session's runtime sees it.
   */
  path: string;
  /**
   * Read as UTF-8 with a header row for CSV and TSV, using each engine's usual reader for the format.
   */
  format: "csv" | "tsv" | "parquet" | "jsonl";
}
export interface PreviewStepRequest {
  kind: "previewStep";
  sessionId: string;
  revision: number;
  step: TransformStep;
  replaceStepId?: string;
  offset: number;
  limit: number;
  columnOffset: number;
  columnLimit: number;
}
export interface TransformStepTemplate {
  id: string;
  kind: OperationKind;
  params: {
    [k: string]: unknown;
  };
}
export interface SortRowsParams {
  /**
   * @minItems 1
   */
  rules: [TransformSortRule, ...TransformSortRule[]];
}
export interface TransformSortRule {
  column: ColumnReference;
  direction: "asc" | "desc";
  nulls: "first" | "last";
}
export interface ColumnReference {
  id: string;
  name: string;
}
export interface FilterRowsParams {
  filterModel: TransformFilterModel;
}
export interface TransformFilterModel {
  logic?: "and" | "or";
  filters: TransformColumnFilter[];
  sort: TransformSortRule[];
}
export interface TransformColumnFilter {
  column: ColumnReference;
  type: ColumnType;
  logic?: "and" | "or";
  valueFilter?: {
    kind: "values";
    selectedValues: unknown[];
    includeNulls: boolean;
    includeNaN: boolean;
    search?: string;
  };
  predicates: PredicateFilter[];
}
export interface DropMissingRowsParams {
  columns?: ColumnReference[];
  how?: "any" | "all";
}
/**
 * Legacy single column target. Use columns for new steps.
 */
export interface ColumnReference1 {
  id: string;
  name: string;
}
export interface DropDuplicatesParams {
  columns?: NonEmptyColumnReferenceArray;
  keep?: "first" | "last" | "none";
}
export interface MarkDuplicatesParams {
  columns: NonEmptyColumnReferenceArray;
  newColumn: string;
}
export interface ColumnsParams {
  columns: NonEmptyColumnReferenceArray;
}
export interface RenameColumnParams {
  column: ColumnReference;
  newName: string;
}
export interface ExtractStructFieldsParams {
  column: ColumnReference;
  /**
   * Ordered direct scalar fields with unique field names and unique output names. Native output collision rules also apply.
   *
   * @minItems 1
   * @maxItems 64
   */
  fields: [ExtractStructField, ...ExtractStructField[]];
}
export interface ExtractStructField {
  field: ExtractStructFieldName;
  newColumn: ExtractStructFieldName;
}
export interface ExplodeListParams {
  column: ColumnReference;
}
/**
 * Legacy single column target. Use columns for new steps.
 */
export interface ColumnReference2 {
  id: string;
  name: string;
}
export interface ExpressionParams {
  newColumn: string;
  resultType: "float" | "string" | "boolean";
  expression: ExpressionNode;
}
export interface ExpressionColumnNode {
  kind: "column";
  column: ColumnReference;
  columnType: ColumnType;
}
export interface ExpressionLiteralNode {
  kind: "literal";
  value: string | boolean | null | number;
}
export interface ExpressionBinaryNode {
  kind: "binary";
  operator: FormulaOperator;
  left: ExpressionNode;
  right: ExpressionNode;
}
export interface ExpressionCallNode {
  kind: "call";
  function: "abs" | "round" | "clip" | "log" | "sqrt" | "coalesce" | "lower" | "upper" | "trim" | "length" | "concat";
  /**
   * @minItems 1
   * @maxItems 8
   */
  arguments:
    | [ExpressionNode]
    | [ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    | [
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode
      ];
}
export interface ExpressionConditionNode {
  kind: "condition";
  column: ColumnReference;
  columnType: ColumnType;
  predicate: PredicateFilter;
}
export interface ExpressionLogicNode {
  kind: "logic";
  operator: "and" | "or" | "not";
  /**
   * @minItems 1
   * @maxItems 8
   */
  operands:
    | [ExpressionNode]
    | [ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    | [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    | [
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode,
        ExpressionNode
      ];
}
export interface ExpressionCaseNode {
  kind: "case";
  /**
   * @minItems 1
   * @maxItems 16
   */
  branches:
    | [ExpressionCaseBranch]
    | [ExpressionCaseBranch, ExpressionCaseBranch]
    | [ExpressionCaseBranch, ExpressionCaseBranch, ExpressionCaseBranch]
    | [ExpressionCaseBranch, ExpressionCaseBranch, ExpressionCaseBranch, ExpressionCaseBranch]
    | [ExpressionCaseBranch, ExpressionCaseBranch, ExpressionCaseBranch, ExpressionCaseBranch, ExpressionCaseBranch]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ]
    | [
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch,
        ExpressionCaseBranch
      ];
  otherwise: ExpressionNode;
}
export interface ExpressionCaseBranch {
  when: ExpressionNode;
  then: ExpressionNode;
}
export interface ColumnOutputParams {
  column: ColumnReference;
  newColumn: string;
}
export interface OneHotEncodeParams {
  columns: NonEmptyColumnReferenceArray;
  prefixSeparator?: string;
  dropOriginal?: boolean;
}
export interface MultiLabelBinarizeParams {
  column: ColumnReference;
  delimiter: string;
  prefix?: string;
  dropOriginal?: boolean;
}
export interface FindReplaceParams {
  column: ColumnReference;
  find: string;
  replacement: string;
  regex?: boolean;
  newColumn?: string;
}
export interface ReplaceMatchesParams {
  columns: NonEmptyColumnReferenceArray;
  find: string;
  replacement: string;
  matchCase: boolean;
  wholeCell: boolean;
  /**
   * Whose displayed values the step matches. Portable steps change text, integer, and date columns, digit/sign float searches, and whole-cell case-insensitive boolean searches, which every engine spells alike; python and r steps replay only on engines with that spelling.
   */
  spelling: "portable" | "python" | "r";
  /**
   * Zero-based position of the only row to change in the step's input. Requires exactly one column.
   */
  row?: number;
}
/**
 * Legacy single column target. Use columns for new steps.
 */
export interface ColumnReference3 {
  id: string;
  name: string;
}
export interface SplitTextParams {
  column: ColumnReference;
  delimiter: string;
  index: number;
  newColumn: string;
}
export interface SplitTextColumnsParams {
  column: ColumnReference;
  /**
   * A non-empty literal delimiter; regular-expression interpretation is never used.
   */
  delimiter: string;
  /**
   * Ordered output names. Parts beyond this fixed output count are ignored.
   *
   * @minItems 2
   * @maxItems 64
   */
  newColumns: [string, string, ...string[]];
}
export interface ExtractRegexGroupParams {
  column: ColumnReference;
  /**
   * A case-sensitive portable regular-expression pattern. The first leftmost match is used; unsupported dialect constructs are rejected before dispatch.
   */
  pattern: string;
  /**
   * Capture group to return. Group 0 selects the complete match.
   */
  group: number;
  /**
   * A single-line portable output name of at most 1,024 UTF-8 bytes; exact byte validation is enforced by every decoder.
   */
  newColumn: string;
}
/**
 * Legacy single column target. Use columns for new steps.
 */
export interface ColumnReference4 {
  id: string;
  name: string;
}
export interface DenseRankParams {
  column: ColumnReference;
  direction: "asc" | "desc";
  newColumn: string;
}
export interface ColumnOptionalOutputParams {
  column: ColumnReference;
  newColumn?: string;
}
/**
 * Legacy single column target. Use columns for new steps.
 */
export interface ColumnReference5 {
  id: string;
  name: string;
}
export interface FormatDatetimeParams {
  column: ColumnReference;
  format: string;
  newColumn?: string;
}
export interface PivotLongerParams {
  /**
   * Ordered compatible scalar columns. Output rows are grouped by this selected-column order and preserve source order within each group.
   *
   * @minItems 2
   * @maxItems 64
   */
  columns: [ColumnReference, ColumnReference, ...ColumnReference[]];
  /**
   * Name of the stable string output containing each selected public column name; exact UTF-8 byte validation is enforced by every decoder.
   */
  labelColumn: string;
  /**
   * Name of the scalar output containing the selected values without lossy common-type coercion; exact UTF-8 byte validation is enforced by every decoder.
   */
  valueColumn: string;
}
export interface PivotWiderParams {
  namesFrom: ColumnReference6;
  valuesFrom: ColumnReference7;
  /**
   * Ordered fixed outputs. Duplicate identifier-and-key rows are errors; missing declared combinations become typed nulls.
   *
   * @minItems 2
   * @maxItems 64
   */
  outputs: [PivotWiderOutput, PivotWiderOutput, ...PivotWiderOutput[]];
}
/**
 * A portable text or factor scalar whose complete non-null domain must be declared by outputs.
 */
export interface ColumnReference6 {
  id: string;
  name: string;
}
/**
 * A distinct compatible scalar column copied without aggregation or common-type coercion.
 */
export interface ColumnReference7 {
  id: string;
  name: string;
}
export interface PivotWiderOutput {
  key: TypedSelectionToken;
  /**
   * An explicit output name. Exact UTF-8 byte and portable collision validation is enforced by every decoder.
   */
  name: string;
}
/**
 * A versioned, present string selection token matching one exact names-from value.
 */
export interface TypedSelectionToken {
  kind: "typedSelection";
  version: 1;
  columnType: ColumnType;
  cell: CellValue;
}
export interface CellValue {
  kind: TypedCellKind;
  raw?: unknown;
  display: string;
  isNull: boolean;
  isNaN: boolean;
  sign?: -1 | 1;
}
export interface LookupColumnsParams {
  file: LookupFile;
  /**
   * Every pair must match. A missing value in any key never matches, and each complete key may appear at most once in the lookup file.
   *
   * @minItems 1
   * @maxItems 8
   */
  keys:
    | [LookupKey]
    | [LookupKey, LookupKey]
    | [LookupKey, LookupKey, LookupKey]
    | [LookupKey, LookupKey, LookupKey, LookupKey]
    | [LookupKey, LookupKey, LookupKey, LookupKey, LookupKey]
    | [LookupKey, LookupKey, LookupKey, LookupKey, LookupKey, LookupKey]
    | [LookupKey, LookupKey, LookupKey, LookupKey, LookupKey, LookupKey, LookupKey]
    | [LookupKey, LookupKey, LookupKey, LookupKey, LookupKey, LookupKey, LookupKey, LookupKey];
  /**
   * Ordered lookup columns appended under new names. Rows without a match get missing values.
   *
   * @minItems 1
   * @maxItems 64
   */
  columns: [LookupOutput, ...LookupOutput[]];
}
export interface LookupKey {
  column: ColumnReference8;
  /**
   * The lookup-file column of the same type whose values must equal this column's.
   */
  lookupColumn: string;
}
/**
 * A text, integer, Boolean or date column of the current data.
 */
export interface ColumnReference8 {
  id: string;
  name: string;
}
export interface LookupOutput {
  lookupColumn: LookupColumnName;
  newColumn: LookupColumnName;
}
export interface GroupByParams {
  keys: NonEmptyColumnReferenceArray;
  /**
   * @minItems 1
   */
  aggregations: [Aggregation, ...Aggregation[]];
}
export interface Aggregation {
  column: ColumnReference;
  operation: "sum" | "mean" | "min" | "max" | "median" | "count" | "nUnique" | "first" | "last";
  alias: string;
}
export interface ByExampleParams {
  /**
   * @minItems 1
   * @maxItems 16
   */
  sourceColumns:
    | [ColumnReference]
    | [ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ];
  newColumn: string;
  /**
   * @minItems 2
   * @maxItems 64
   */
  examples: [ByExampleItem, ByExampleItem, ...ByExampleItem[]];
  program?: ByExampleProgram;
  /**
   * @maxItems 64
   */
  warnings?: string[];
  candidateCount?: number;
}
export interface ByExampleItem {
  /**
   * @minItems 1
   * @maxItems 16
   */
  inputs:
    | [JsonScalar]
    | [JsonScalar, JsonScalar]
    | [JsonScalar, JsonScalar, JsonScalar]
    | [JsonScalar, JsonScalar, JsonScalar, JsonScalar]
    | [JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar]
    | [JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar]
    | [JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar]
    | [JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar]
    | [JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar, JsonScalar]
    | [
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar
      ]
    | [
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar
      ]
    | [
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar
      ]
    | [
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar
      ]
    | [
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar
      ]
    | [
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar
      ]
    | [
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar,
        JsonScalar
      ];
  output: JsonScalar;
}
export interface CustomCodeParams {
  code: string;
}
export interface SliceRowsParams {
  /**
   * Keep the first rows, keep the last rows, or take a deterministic seeded random sample.
   */
  mode: "first" | "last" | "random";
  /**
   * Number of rows to keep. Required for first and last; alternative to percentage for random.
   */
  count?: number;
  /**
   * Percentage of rows to sample for a random sample. Used instead of count.
   */
  percentage?: number;
  /**
   * Deterministic random seed. Required for random mode.
   */
  seed?: number;
  stratifyColumn?: ColumnReference9;
}
/**
 * Optional column used to allocate a random sample proportionally across its distinct values.
 */
export interface ColumnReference9 {
  id: string;
  name: string;
}
export interface CombineColumnsParams {
  /**
   * @minItems 2
   * @maxItems 16
   */
  columns:
    | [ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference, ColumnReference]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ]
    | [
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference,
        ColumnReference
      ];
  delimiter: string;
  /**
   * Skip missing values, return missing when any value is missing, or render each missing value as empty text.
   */
  nullHandling: "skipNulls" | "propagateNull" | "emptyString";
  newColumn: string;
}
/**
 * Provide exactly one of file or variable. Output columns follow left-side order then right-only column order, with typed missing values for absent columns and strict compatible-type widening for shared columns.
 */
export interface AppendFileParams {
  file?: LookupFile1;
  /**
   * An exact column name of at most 1024 UTF-8 bytes, without NUL, CR or LF.
   */
  variable?: string;
}
/**
 * A CSV, TSV, Parquet, or JSON Lines file to append after the current rows.
 */
export interface LookupFile1 {
  /**
   * The absolute path of the lookup file as the session's runtime sees it.
   */
  path: string;
  /**
   * Read as UTF-8 with a header row for CSV and TSV, using each engine's usual reader for the format.
   */
  format: "csv" | "tsv" | "parquet" | "jsonl";
}
/**
 * Provide exactly one of file or variable. Output columns follow left-side order, with matching key pairs coalesced into the left key columns for right and full joins, followed by selected right columns under new names.
 */
export interface JoinTablesParams {
  joinType: JoinType;
  file?: LookupFile2;
  /**
   * An exact column name of at most 1024 UTF-8 bytes, without NUL, CR or LF.
   */
  variable?: string;
  /**
   * Every pair must match and null keys never match. Duplicate right keys emit one output row per match.
   *
   * @minItems 1
   * @maxItems 8
   */
  keys:
    | [JoinKey]
    | [JoinKey, JoinKey]
    | [JoinKey, JoinKey, JoinKey]
    | [JoinKey, JoinKey, JoinKey, JoinKey]
    | [JoinKey, JoinKey, JoinKey, JoinKey, JoinKey]
    | [JoinKey, JoinKey, JoinKey, JoinKey, JoinKey, JoinKey]
    | [JoinKey, JoinKey, JoinKey, JoinKey, JoinKey, JoinKey, JoinKey]
    | [JoinKey, JoinKey, JoinKey, JoinKey, JoinKey, JoinKey, JoinKey, JoinKey];
  /**
   * Ordered right-table columns appended under new names. Must be empty for semi and anti joins.
   *
   * @maxItems 64
   */
  columns: JoinOutput[];
}
/**
 * A CSV, TSV, Parquet, or JSON Lines file to join with the current rows.
 */
export interface LookupFile2 {
  /**
   * The absolute path of the lookup file as the session's runtime sees it.
   */
  path: string;
  /**
   * Read as UTF-8 with a header row for CSV and TSV, using each engine's usual reader for the format.
   */
  format: "csv" | "tsv" | "parquet" | "jsonl";
}
export interface JoinKey {
  column: ColumnReference10;
  /**
   * An exact column name of at most 1024 UTF-8 bytes, without NUL, CR or LF.
   */
  rightColumn: string;
}
/**
 * A text, integer, Boolean or date column of the current data.
 */
export interface ColumnReference10 {
  id: string;
  name: string;
}
export interface JoinOutput {
  rightColumn: LookupColumnName;
  newColumn: LookupColumnName;
}
export interface ExtractDatetimePartParams {
  column: ColumnReference;
  part: "year" | "quarter" | "month" | "week" | "day" | "weekday" | "hour" | "minute" | "second";
  newColumn?: string;
}
export interface TruncateDatetimeParams {
  column: ColumnReference;
  part: "year" | "month" | "week" | "day" | "hour" | "minute";
  newColumn?: string;
}
export interface DateDiffParams {
  startColumn: ColumnReference;
  endColumn: ColumnReference;
  unit: "day" | "hour" | "second";
  newColumn: string;
}
export interface DateAddParams {
  column: ColumnReference;
  amount: number;
  unit: "year" | "quarter" | "month" | "week" | "day" | "hour" | "minute" | "second";
  newColumn?: string;
}
export interface ConvertTimezoneParams {
  column: ColumnReference;
  timezone: string;
  newColumn?: string;
}
export interface SqlQueryParams {
  /**
   * One read-only SELECT or WITH query. The current dataframe is available as the table df.
   */
  query: string;
}
export interface InspectStepRequest {
  kind: "inspectStep";
  sessionId: string;
  revision: number;
  stepId: string;
  offset: number;
  limit: number;
  columnOffset: number;
  columnLimit: number;
}
export interface ApplyDraftRequest {
  kind: "applyDraft";
  sessionId: string;
  revision: number;
  offset: number;
  limit: number;
  columnOffset: number;
  columnLimit: number;
}
export interface DiscardDraftRequest {
  kind: "discardDraft";
  sessionId: string;
  revision: number;
  offset: number;
  limit: number;
  columnOffset: number;
  columnLimit: number;
}
export interface UndoStepRequest {
  kind: "undoStep";
  sessionId: string;
  revision: number;
  offset: number;
  limit: number;
  columnOffset: number;
  columnLimit: number;
}
export interface RedoStepRequest {
  kind: "redoStep";
  sessionId: string;
  revision: number;
  offset: number;
  limit: number;
  columnOffset: number;
  columnLimit: number;
  viewRequestId: string;
}
export interface ExportDataRequest {
  kind: "exportData";
  sessionId: string;
  revision: number;
  path: string;
  options: ExportOptions;
  targetIdentity?: ExportTargetIdentity;
}
/**
 * Explicit CSV serialization choices. The host offers confirmed import options as defaults without making them immutable.
 */
export interface CsvExportOptions {
  format: "csv";
  /**
   * Exactly one non-NUL, non-line-break Unicode scalar value, distinct from quoteChar.
   */
  delimiter: string;
  /**
   * Exactly one non-NUL, non-line-break Unicode scalar value, distinct from delimiter.
   */
  quoteChar: string;
  encoding: string;
  header: boolean;
  rowAxisPolicy?: RowAxisExportPolicy;
}
/**
 * Parquet serialization choices. CSV-only dialect fields are invalid.
 */
export interface ParquetExportOptions {
  format: "parquet";
  compression?: ParquetCompression;
  rowAxisPolicy?: RowAxisExportPolicy;
}
/**
 * Newline-delimited JSON export choices. Each line is one JSON object.
 */
export interface JsonlExportOptions {
  format: "jsonl";
  rowAxisPolicy?: RowAxisExportPolicy;
}
/**
 * Excel workbook export choices for .xlsx files.
 */
export interface ExcelExportOptions {
  format: "xlsx";
  rowAxisPolicy?: RowAxisExportPolicy;
}
/**
 * Arrow IPC file export choices for .feather and .ipc files.
 */
export interface FeatherExportOptions {
  format: "feather";
  rowAxisPolicy?: RowAxisExportPolicy;
}
export interface ExportTargetIdentity {
  device: string;
  inode: string;
}
export interface GenerateRunnableScriptRequest {
  kind: "generateRunnableScript";
  sessionId: string;
  revision: number;
}
export interface CloseSessionRequest {
  kind: "closeSession";
  sessionId: string;
  revision: number;
}
export interface CancelRequest {
  kind: "cancelRequest";
  targetRequestId: string;
}
export interface ConfirmedView {
  filterModel: FilterModel;
  viewChangeEpoch: number;
}
export interface RuntimeResponseEnvelope {
  protocolVersion: ProtocolVersion;
  requestId: string;
  response: OpenWranglerResponse;
}
export interface InitializedResponse {
  kind: "initialized";
  protocolVersion: ProtocolVersion;
  runtimeVersion: string;
  capabilities: SourceCapabilities;
}
export interface SourceCapabilities {
  editable: boolean;
  lazy: boolean;
  cancel: boolean;
  exportCsv: boolean;
  exportParquet: boolean;
  exportJsonl?: boolean;
  exportExcel?: boolean;
  exportFeather?: boolean;
  notebookInsert: boolean;
  documentInsert?: boolean;
  filter?: boolean;
  sort?: boolean;
  profile?: boolean;
  columnValues?: boolean;
  find?: boolean;
  pairAnalysis?: boolean;
  dataHealth?: boolean;
  supportedOperations?: OperationKind[];
}
export interface SessionOpenedResponse {
  kind: "sessionOpened";
  metadata: SessionMetadata;
  page: LiveGridPage;
  summaries: ColumnSummary[];
}
export interface SessionMetadata {
  protocolVersion: ProtocolVersion;
  sessionId: string;
  revision: number;
  backend: DataBackend;
  /**
   * Required only for a confirmed live R session; forbidden for every other backend.
   */
  rDataframeFlavor?: "r.data.frame" | "r.tibble" | "r.data.table";
  rLibrary?: RLibrary;
  mode: SessionMode;
  source: SessionSource;
  capabilities: SourceCapabilities;
  shape: SessionDataShape;
  filteredShape: SessionDataShape;
  schema: ColumnSchema[];
  rowAxis?: RowAxis;
  filterModel: FilterModel;
  steps: RetainedTransformStep[];
  latestStepInputSchema?: ColumnSchema[];
  draftStep?: RetainedTransformStep;
  draftReplacesStepId?: string;
  stats?: DatasetStats;
  /**
   * Last-confirmed availability of an undone command in this runtime session. Absence means unavailable.
   */
  canRedo?: boolean;
}
/**
 * Live-session shape. A null row count means the backend deliberately has not run a full count.
 */
export interface SessionDataShape {
  rows: number | null;
  columns: number;
}
export interface ColumnSchema {
  id: string;
  name: string;
  position: number;
  rawType: string;
  type: ColumnType;
  nullable: boolean;
}
export interface RowAxis {
  kind: RowAxisKind;
  /**
   * Ordered row-axis level names. Null represents an unnamed level.
   *
   * @maxItems 64
   */
  levelNames: (string | null)[];
}
export interface DatasetStats {
  missingCells: number;
  missingRows: number;
  duplicateRows: number | null;
  missingValuesByColumn: {
    column: string;
    count: number;
  }[];
}
export interface GridPage {
  offset: number;
  limit: number;
  totalRows: number;
  /**
   * Ordered stable identities for projected row values.
   */
  columnIds: string[];
  rows: DataRow[];
}
export interface DataRow {
  id: string;
  rowNumber: number;
  /**
   * Optional source row label. rowNumber remains the zero-based logical grid position.
   */
  rowLabel?: string;
  values: CellValue[];
}
/**
 * A bounded live page whose distributed backend has not run a full count.
 */
export interface UnknownTotalGridPage {
  offset: number;
  limit: number;
  totalRows: null;
  hasMore: true;
  /**
   * Ordered stable identities for projected row values.
   */
  columnIds: string[];
  rows: DataRow[];
}
export interface ColumnSummary {
  columnId: string;
  column: string;
  type: ColumnType;
  rawType: string;
  totalCount: number;
  nullCount: number;
  nanCount: number;
  distinctCount?: number;
  numeric?: NumericSummary;
  text?: TextSummary;
  visualization?: ColumnVisualization;
  topValues: ValueCount[];
}
export interface NumericSummary {
  min?: number;
  max?: number;
  mean?: number;
  median?: number;
  q1?: number;
  q3?: number;
  std?: number;
  sum?: number;
  exactMin?: CellValue;
  exactMax?: CellValue;
  exactSum?: CellValue;
}
export interface TextSummary {
  emptyCount: number;
  minLength?: number;
  maxLength?: number;
  meanLength?: number;
}
export interface NumericBin {
  min: number;
  max: number;
  count: number;
}
export interface ValueCount {
  value: string;
  count: number;
  /**
   * Exact selection token; null means selection is unavailable. Omission retains legacy raw-value selection.
   */
  selectionValue?: TypedSelectionToken1 | null;
}
/**
 * Typed representative for a distinct-value group whose display text alone is ambiguous.
 */
export interface TypedSelectionToken1 {
  kind: "typedSelection";
  version: 1;
  columnType: ColumnType;
  cell: CellValue;
}
export interface PageResponse {
  kind: "page";
  revision: number;
  viewRequestId: string;
  page: LiveGridPage;
  metadata: SessionMetadata;
}
export interface SummaryResponse {
  kind: "summary";
  revision: number;
  viewRequestId: string;
  summaries: ColumnSummary[];
}
export interface DatasetStatsResponse {
  kind: "datasetStats";
  revision: number;
  viewRequestId: string;
  stats: DatasetStats;
}
export interface ValuesResponse {
  kind: "columnValues";
  revision: number;
  viewRequestId: string;
  column: string;
  values: ValueCount[];
  hasMore: boolean;
}
export interface ColumnPairAnalysisResponse {
  kind: "columnPairAnalysis";
  revision: number;
  viewRequestId: string;
  /**
   * @minItems 2
   * @maxItems 2
   */
  columnIds: [string, string];
  analysis: ColumnPairAnalysis;
}
export interface PairNumericNumericAnalysis {
  kind: "numericNumeric";
  x: PairNumericAxis;
  y: PairNumericAxis;
  gridBins: number;
  /**
   * @maxItems 1024
   */
  cells: PairNumericGridCell[];
  pairCount: number;
  pearson: number | null;
  spearman: number | null;
  sampled: boolean;
  sampleSize: number;
}
export interface PairNumericAxis {
  columnId: string;
  column: string;
  min: number | null;
  max: number | null;
  validCount: number;
}
export interface PairNumericGridCell {
  x: number;
  y: number;
  count: number;
}
export interface PairCategoricalNumericAnalysis {
  kind: "categoricalNumeric";
  category: PairCategoryAxis;
  numeric: PairNumericAxis;
  /**
   * @maxItems 8
   */
  groups:
    | []
    | [PairBoxGroup]
    | [PairBoxGroup, PairBoxGroup]
    | [PairBoxGroup, PairBoxGroup, PairBoxGroup]
    | [PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup]
    | [PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup]
    | [PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup]
    | [PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup]
    | [PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup, PairBoxGroup];
  otherCount: number;
  missingCount: number;
  sampled: boolean;
  sampleSize: number;
}
export interface PairCategoryAxis {
  columnId: string;
  column: string;
  /**
   * @maxItems 8
   */
  categories:
    | []
    | [PairCategoryCount]
    | [PairCategoryCount, PairCategoryCount]
    | [PairCategoryCount, PairCategoryCount, PairCategoryCount]
    | [PairCategoryCount, PairCategoryCount, PairCategoryCount, PairCategoryCount]
    | [PairCategoryCount, PairCategoryCount, PairCategoryCount, PairCategoryCount, PairCategoryCount]
    | [PairCategoryCount, PairCategoryCount, PairCategoryCount, PairCategoryCount, PairCategoryCount, PairCategoryCount]
    | [
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount
      ]
    | [
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount,
        PairCategoryCount
      ];
  otherCount: number;
  missingCount: number;
}
export interface PairCategoryCount {
  value: string;
  count: number;
}
export interface PairBoxGroup {
  value: string;
  count: number;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  mean: number;
}
export interface PairCategoricalCategoricalAnalysis {
  kind: "categoricalCategorical";
  x: PairCategoryAxis;
  y: PairCategoryAxis;
  /**
   * @maxItems 64
   */
  cells: PairContingencyCell[];
  otherCount: number;
  missingCount: number;
  sampled: boolean;
  sampleSize: number;
}
export interface PairContingencyCell {
  x: number;
  y: number;
  count: number;
}
export interface DataHealthResponse {
  kind: "dataHealth";
  revision: number;
  viewRequestId: string;
  /**
   * @maxItems 256
   */
  findings: DataHealthFinding[];
  scannedRows: number;
  sampled: boolean;
}
export interface DataHealthFinding {
  id: string;
  kind: DataHealthFindingKind;
  severity: DataHealthSeverity;
  columnId: string;
  column: string;
  message: string;
  count: number;
  /**
   * @maxItems 5
   */
  examples:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string];
  suggestedStep?: TransformStep;
}
export interface FindResponse {
  kind: "cellsFound";
  revision: number;
  viewRequestId: string;
  matchCount: number;
  match?: FoundCell;
}
export interface FoundCell {
  row: number;
  columnId: string;
  ordinal: number;
  position?: number;
}
export interface LookupFileDescribedResponse {
  kind: "lookupFileDescribed";
  revision: number;
  /**
   * The lookup file's columns and types as this session's engine reads them.
   *
   * @maxItems 2048
   */
  columns: LookupFileColumn[];
  rowCount: number;
}
export interface LookupFileColumn {
  name: string;
  rawType: string;
  type: ColumnType;
}
export interface StepPreviewResponse {
  kind: "stepPreview";
  revision: number;
  metadata: SessionMetadata;
  page: GridPage;
  diff: DataDiff;
  code: string;
  remainingMissingCells?: number;
  warnings?: string[];
}
export interface DataDiff {
  addedRows: number;
  removedRows: number;
  addedColumns: string[];
  removedColumns: string[];
  changedCells: number;
  cells: CellDiff[];
  truncated: boolean;
}
export interface CellDiff {
  rowNumber: number;
  columnId: string;
  column: string;
  before: CellValue | null;
  after: CellValue | null;
}
export interface StepInspectionResponse {
  kind: "stepInspection";
  revision: number;
  stepId: string;
  stepIndex: number;
  inputPage: GridPage;
  outputPage: GridPage;
  inputSchema: ColumnSchema[];
  outputSchema: ColumnSchema[];
  inputRowAxis: RowAxis;
  outputRowAxis: RowAxis;
  diff: DataDiff;
  code: string;
  pipeline?: PipelineWaterfall;
  /**
   * @maxItems 12
   */
  shifts?:
    | []
    | [ColumnShift]
    | [ColumnShift, ColumnShift]
    | [ColumnShift, ColumnShift, ColumnShift]
    | [ColumnShift, ColumnShift, ColumnShift, ColumnShift]
    | [ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift]
    | [ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift]
    | [ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift]
    | [ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift, ColumnShift]
    | [
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift
      ]
    | [
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift
      ]
    | [
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift
      ]
    | [
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift,
        ColumnShift
      ];
}
export interface PipelineWaterfall {
  sourceRows: number;
  /**
   * @maxItems 512
   */
  steps: PipelineWaterfallStep[];
}
export interface PipelineWaterfallStep {
  stepId: string;
  stepIndex: number;
  kind: OperationKind;
  inputRows: number;
  outputRows: number;
}
export interface ColumnShift {
  columnId: string;
  column: string;
  type: ColumnType;
  inputCount: number;
  outputCount: number;
  inputNullRate: number;
  outputNullRate: number;
  nullRateDelta: number;
  inputDistribution?: ColumnVisualization;
  outputDistribution?: ColumnVisualization;
}
export interface PlanUpdatedResponse {
  kind: "planUpdated";
  action: "apply" | "discard" | "undo" | "redo";
  revision: number;
  metadata: SessionMetadata;
  page: GridPage;
  code: string;
  viewRequestId?: string;
}
export interface DataExportedResponse {
  kind: "dataExported";
  revision: number;
  path: string;
  format: "csv" | "parquet" | "jsonl" | "xlsx" | "feather";
  shape: DataShape;
}
export interface DataShape {
  rows: number;
  columns: number;
}
export interface RunnableScriptResponse {
  kind: "runnableScript";
  revision: number;
  code: string;
}
export interface SessionClosedResponse {
  kind: "sessionClosed";
  sessionId: string;
}
export interface ProgressResponse {
  kind: "progress";
  stage: string;
  message: string;
  completed?: number;
  total?: number;
}
export interface CancelledResponse {
  kind: "cancelled";
  targetRequestId: string;
  viewRequestId?: string;
}
export interface ErrorResponse {
  kind: "error";
  code: string;
  message: string;
  detail?: string;
  recoverable: boolean;
  sessionId?: string;
  viewRequestId?: string;
}
export interface RRuntimeRequestEnvelope {
  protocolVersion: ProtocolVersion;
  requestId: string;
  priority: RequestPriority;
  request: RRuntimeRequest;
}
export interface RListExcelSheetsRequest {
  kind: "listExcelSheets";
  sessionId: string;
}
export interface ROpenSessionRequest {
  kind: "openSession";
  sessionId: string;
  variableName: string;
  library: RLibrary;
  page: RPageWindow;
  cloneFromSessionId?: string;
  cloneFromRevision?: number;
}
export interface RPageWindow {
  rowOffset: number;
  rowLimit: number;
  columnOffset: number;
  columnLimit: number;
  view: RViewQuery;
}
export interface RViewQuery {
  logic?: "and" | "or";
  filters: RColumnFilter[];
  sorts: TransformSortRule[];
}
export interface RColumnFilter {
  column: ColumnReference;
  type: RColumnFilterType;
  logic?: "and" | "or";
  valueFilter?: RValueFilter;
  predicates: RViewPredicate[];
}
export interface RValueFilter {
  kind: "values";
  selectedValues: RViewValue[];
  includeNulls: boolean;
  includeNaN: boolean;
  search?: string;
}
export interface RViewPredicate {
  kind: "predicate";
  operator:
    | "equals"
    | "notEquals"
    | "contains"
    | "startsWith"
    | "endsWith"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "between"
    | "isNull"
    | "isNotNull"
    | "isNaN"
    | "isNotNaN";
  value?: RViewValue;
  secondValue?: RViewValue;
}
export interface RGetPageRequest {
  kind: "getPage";
  sessionId: string;
  page: RPageWindow;
}
export interface RBeginSummaryRequest {
  kind: "beginSummary";
  sessionId: string;
  summaryId: string;
  /**
   * @minItems 1
   */
  columns: [ColumnReference, ...ColumnReference[]];
  view: RViewQuery;
}
export interface RContinueSummaryRequest {
  kind: "continueSummary";
  sessionId: string;
  summaryId: string;
  revision: number;
}
export interface RCloseSummaryRequest {
  kind: "closeSummary";
  sessionId: string;
  summaryId: string;
}
export interface RBeginDatasetStatsRequest {
  kind: "beginDatasetStats";
  sessionId: string;
  statsId: string;
  view: RViewQuery;
}
export interface RContinueDatasetStatsRequest {
  kind: "continueDatasetStats";
  sessionId: string;
  statsId: string;
  revision: number;
}
export interface RCloseDatasetStatsRequest {
  kind: "closeDatasetStats";
  sessionId: string;
  statsId: string;
}
export interface RGetSummaryRequest {
  kind: "getSummary";
  sessionId: string;
  /**
   * @minItems 1
   */
  columns: [ColumnReference, ...ColumnReference[]];
  view: RViewQuery;
}
export interface RGetDatasetStatsRequest {
  kind: "getDatasetStats";
  sessionId: string;
  view: RViewQuery;
}
export interface RGetColumnValuesRequest {
  kind: "getColumnValues";
  sessionId: string;
  column: ColumnReference;
  view: RViewQuery;
  search: string | null;
  limit: number;
}
export interface RDescribeLookupFileRequest {
  kind: "describeLookupFile";
  sessionId: string;
  file: LookupFile;
}
export interface RFindCellsRequest {
  kind: "findCells";
  sessionId: string;
  view: RViewQuery;
  query: string;
  matchCase: boolean;
  wholeCell: boolean;
  direction: "next" | "previous";
  columns: [ColumnReference, ...ColumnReference[]] | null;
  from: RFindOrigin | null;
  includeFrom: boolean;
  includePosition: boolean;
}
export interface RFindOrigin {
  row: number;
  column: ColumnReference;
}
export interface RPreviewStepRequest {
  kind: "previewStep";
  sessionId: string;
  revision: number;
  step: TransformStep;
  page: RPageWindow;
  replaceStepId?: string;
}
export interface RRedoStepRequest {
  kind: "redoStep";
  sessionId: string;
  revision: number;
  expectedStepId: string;
  page: RPageWindow;
}
export interface RApplyDraftRequest {
  kind: "applyDraft";
  sessionId: string;
  revision: number;
  page: RPageWindow;
}
export interface RDiscardDraftRequest {
  kind: "discardDraft";
  sessionId: string;
  revision: number;
  page: RPageWindow;
}
export interface RUndoStepRequest {
  kind: "undoStep";
  sessionId: string;
  revision: number;
  page: RPageWindow;
}
export interface RInspectStepInfoRequest {
  kind: "inspectStepInfo";
  sessionId: string;
  revision: number;
  stepId: string;
}
export interface RInspectStepPageRequest {
  kind: "inspectStepPage";
  sessionId: string;
  revision: number;
  stepId: string;
  side: "input" | "output";
  page: RPageWindow;
}
export interface RGenerateRunnableScriptRequest {
  kind: "generateRunnableScript";
  sessionId: string;
  revision: number;
}
export interface RExportDataRequest {
  kind: "exportData";
  sessionId: string;
  revision: number;
  exportId: string;
  options: ExportOptions;
}
export interface RReadDataExportRequest {
  kind: "readDataExport";
  sessionId: string;
  revision: number;
  exportId: string;
  offset: number;
  limit: number;
}
export interface RCloseDataExportRequest {
  kind: "closeDataExport";
  sessionId: string;
  revision: number;
  exportId: string;
}
export interface RCloseSessionRequest {
  kind: "closeSession";
  sessionId: string;
}
export interface RRuntimeResponseEnvelope {
  protocolVersion: ProtocolVersion;
  requestId: string;
  response: RRuntimeResponse;
}
export interface RSummaryPendingResponse {
  kind: "summaryPending";
  sessionId: string;
  summaryId: string;
  revision: number;
}
export interface RSummaryCompleteResponse {
  kind: "summaryComplete";
  sessionId: string;
  summaryId: string;
  revision: number;
  summaries: ColumnSummary[];
}
export interface RSummaryClosedResponse {
  kind: "summaryClosed";
  sessionId: string;
  summaryId: string;
}
export interface RDatasetStatsPendingResponse {
  kind: "datasetStatsPending";
  sessionId: string;
  statsId: string;
  revision: number;
}
export interface RDatasetStatsCompleteResponse {
  kind: "datasetStatsComplete";
  sessionId: string;
  statsId: string;
  revision: number;
  totalRows: number;
  stats: DatasetStats;
}
export interface RDatasetStatsClosedResponse {
  kind: "datasetStatsClosed";
  sessionId: string;
  statsId: string;
}
export interface RExcelSheetsResponse {
  kind: "excelSheets";
  sessionId: string;
  sheets: string[];
}
export interface RPageResponse {
  kind: "page";
  sessionId: string;
  page: RPageContract;
  /**
   * @minItems 1
   * @maxItems 5
   */
  exportFormats?:
    | [RExportFormat]
    | [RExportFormat, RExportFormat]
    | [RExportFormat, RExportFormat, RExportFormat]
    | [RExportFormat, RExportFormat, RExportFormat, RExportFormat]
    | [RExportFormat, RExportFormat, RExportFormat, RExportFormat, RExportFormat];
  library?: RLibrary;
}
/**
 * R frame page contract defined by src/extension/r/rFrameContract.ts (contract version 7).
 */
export interface RPageContract {
  [k: string]: unknown;
}
export interface RClosedResponse {
  kind: "closed";
  sessionId: string;
}
export interface RSummaryResponse {
  kind: "summary";
  sessionId: string;
  summaries: ColumnSummary[];
}
export interface RDatasetStatsResponse {
  kind: "datasetStats";
  sessionId: string;
  totalRows: number;
  stats: DatasetStats;
}
export interface RColumnValuesResponse {
  kind: "columnValues";
  sessionId: string;
  column: string;
  values: ValueCount[];
  hasMore: boolean;
}
export interface RLookupFileDescribedResponse {
  kind: "lookupFileDescribed";
  sessionId: string;
  columns: LookupFileColumn[];
  rowCount: number;
}
export interface RCellsFoundResponse {
  kind: "cellsFound";
  sessionId: string;
  matchCount: number;
  match?: RFoundCell;
}
export interface RFoundCell {
  row: number;
  column: ColumnReference;
  ordinal: number;
  position?: number;
}
export interface RStepPreviewResponse {
  kind: "stepPreview";
  sessionId: string;
  revision: number;
  page: RPageContract;
  diff: DataDiff;
  code: string;
  remainingMissingCells?: number;
  retainedStep?: RetainedTransformStep;
  effectiveView?: RViewQuery;
}
export interface RPlanUpdatedResponse {
  kind: "planUpdated";
  sessionId: string;
  action: "apply" | "discard" | "undo" | "redo";
  revision: number;
  page: RPageContract;
  code: string;
  diff?: DataDiff;
  remainingMissingCells?: number;
  retainedStep?: RetainedTransformStep;
  effectiveView?: RViewQuery;
}
export interface RStepInspectionPageResponse {
  kind: "stepInspectionPage";
  sessionId: string;
  revision: number;
  stepId: string;
  stepIndex: number;
  side: "input" | "output";
  page: RPageContract;
}
export interface RStepInspectionInfoResponse {
  kind: "stepInspectionInfo";
  sessionId: string;
  revision: number;
  stepId: string;
  stepIndex: number;
  code: string;
}
export interface RRunnableScriptResponse {
  kind: "runnableScript";
  sessionId: string;
  revision: number;
  code: string;
}
export interface RDataExportedResponse {
  kind: "dataExported";
  sessionId: string;
  revision: number;
  exportId: string;
  format: RExportFormat;
  rows: number;
  columns: number;
  bytes: number;
}
export interface RDataExportChunkResponse {
  kind: "dataExportChunk";
  sessionId: string;
  revision: number;
  exportId: string;
  offset: number;
  bytes: number;
  data: string;
}
export interface RDataExportClosedResponse {
  kind: "dataExportClosed";
  sessionId: string;
  revision: number;
  exportId: string;
}
export interface RErrorResponse {
  kind: "error";
  code: RDiagnosticCode;
  message: string;
  recoverable: boolean;
  requirements?: RDependencyRequirements;
  sessionId?: string;
}
export interface RDependencyRequirement {
  packageName:
    "jsonlite" | "rlang" | "arrow" | "nanoparquet" | "clock" | "bit64" | "readxl" | "data.table" | "dplyr" | "collapse";
  minimumVersion?: string;
  observedVersion?: string;
  namespaceAvailable: boolean;
  missingExports?: string[];
}

export const columnTypes = Object.freeze([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "duration",
  "binary",
  "list",
  "struct",
  "unknown"
]) satisfies readonly ColumnType[];
export const typedCellKinds = Object.freeze([
  "null",
  "nan",
  "infinity",
  "boolean",
  "number",
  "integer",
  "string",
  "decimal",
  "datetime",
  "date",
  "duration",
  "binary",
  "list",
  "struct",
  "unknown"
]) satisfies readonly TypedCellKind[];
export const rLibraries = Object.freeze(["base", "dplyr", "data.table", "collapse"]) satisfies readonly RLibrary[];

export interface OpenWranglerRequestShape {
  readonly kind: OpenWranglerRequest["kind"];
  readonly required: readonly string[];
  readonly optional: readonly string[];
}

export const openWranglerRequestShapes = Object.freeze([
  Object.freeze({
    kind: "initialize",
    required: Object.freeze(["kind"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "openSession",
    required: Object.freeze(["kind", "source", "pageSize", "columnOffset", "columnLimit"]),
    optional: Object.freeze(["requestedSessionId", "cloneFrom", "backend", "rLibrary", "mode"])
  }),
  Object.freeze({
    kind: "getPage",
    required: Object.freeze([
      "kind",
      "sessionId",
      "revision",
      "viewRequestId",
      "offset",
      "limit",
      "columnOffset",
      "columnLimit",
      "filterModel"
    ]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "getSummary",
    required: Object.freeze(["kind", "sessionId", "revision", "viewRequestId", "filterModel"]),
    optional: Object.freeze(["columnIds"])
  }),
  Object.freeze({
    kind: "getDatasetStats",
    required: Object.freeze(["kind", "sessionId", "revision", "viewRequestId", "filterModel"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "getColumnValues",
    required: Object.freeze(["kind", "sessionId", "revision", "viewRequestId", "column", "filterModel", "limit"]),
    optional: Object.freeze(["search"])
  }),
  Object.freeze({
    kind: "getColumnPairAnalysis",
    required: Object.freeze(["kind", "sessionId", "revision", "viewRequestId", "filterModel", "columnIds"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "scanDataHealth",
    required: Object.freeze(["kind", "sessionId", "revision", "viewRequestId", "filterModel"]),
    optional: Object.freeze(["columnIds"])
  }),
  Object.freeze({
    kind: "findCells",
    required: Object.freeze([
      "kind",
      "sessionId",
      "revision",
      "viewRequestId",
      "filterModel",
      "query",
      "matchCase",
      "wholeCell",
      "direction"
    ]),
    optional: Object.freeze(["columnIds", "from", "includeFrom", "includePosition"])
  }),
  Object.freeze({
    kind: "describeLookupFile",
    required: Object.freeze(["kind", "sessionId", "revision", "file"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "previewStep",
    required: Object.freeze([
      "kind",
      "sessionId",
      "revision",
      "step",
      "offset",
      "limit",
      "columnOffset",
      "columnLimit"
    ]),
    optional: Object.freeze(["replaceStepId"])
  }),
  Object.freeze({
    kind: "inspectStep",
    required: Object.freeze([
      "kind",
      "sessionId",
      "revision",
      "stepId",
      "offset",
      "limit",
      "columnOffset",
      "columnLimit"
    ]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "applyDraft",
    required: Object.freeze(["kind", "sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "discardDraft",
    required: Object.freeze(["kind", "sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "undoStep",
    required: Object.freeze(["kind", "sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "redoStep",
    required: Object.freeze([
      "kind",
      "sessionId",
      "revision",
      "offset",
      "limit",
      "columnOffset",
      "columnLimit",
      "viewRequestId"
    ]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "exportData",
    required: Object.freeze(["kind", "sessionId", "revision", "path", "options"]),
    optional: Object.freeze(["targetIdentity"])
  }),
  Object.freeze({
    kind: "generateRunnableScript",
    required: Object.freeze(["kind", "sessionId", "revision"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "closeSession",
    required: Object.freeze(["kind", "sessionId", "revision"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "cancelRequest",
    required: Object.freeze(["kind", "targetRequestId"]),
    optional: Object.freeze([])
  })
]) satisfies readonly OpenWranglerRequestShape[];

export interface OpenWranglerResponseShape {
  readonly kind: OpenWranglerResponse["kind"];
  readonly required: readonly string[];
  readonly optional: readonly string[];
}

export const openWranglerResponseShapes = Object.freeze([
  Object.freeze({
    kind: "initialized",
    required: Object.freeze(["kind", "protocolVersion", "runtimeVersion", "capabilities"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "sessionOpened",
    required: Object.freeze(["kind", "metadata", "page", "summaries"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "page",
    required: Object.freeze(["kind", "revision", "viewRequestId", "page", "metadata"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "summary",
    required: Object.freeze(["kind", "revision", "viewRequestId", "summaries"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "datasetStats",
    required: Object.freeze(["kind", "revision", "viewRequestId", "stats"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "columnValues",
    required: Object.freeze(["kind", "revision", "viewRequestId", "column", "values", "hasMore"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "columnPairAnalysis",
    required: Object.freeze(["kind", "revision", "viewRequestId", "columnIds", "analysis"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "dataHealth",
    required: Object.freeze(["kind", "revision", "viewRequestId", "findings", "scannedRows", "sampled"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "cellsFound",
    required: Object.freeze(["kind", "revision", "viewRequestId", "matchCount"]),
    optional: Object.freeze(["match"])
  }),
  Object.freeze({
    kind: "lookupFileDescribed",
    required: Object.freeze(["kind", "revision", "columns", "rowCount"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "stepPreview",
    required: Object.freeze(["kind", "revision", "metadata", "page", "diff", "code"]),
    optional: Object.freeze(["remainingMissingCells", "warnings"])
  }),
  Object.freeze({
    kind: "stepInspection",
    required: Object.freeze([
      "kind",
      "revision",
      "stepId",
      "stepIndex",
      "inputPage",
      "outputPage",
      "inputSchema",
      "outputSchema",
      "inputRowAxis",
      "outputRowAxis",
      "diff",
      "code"
    ]),
    optional: Object.freeze(["pipeline", "shifts"])
  }),
  Object.freeze({
    kind: "planUpdated",
    required: Object.freeze(["kind", "action", "revision", "metadata", "page", "code"]),
    optional: Object.freeze(["viewRequestId"])
  }),
  Object.freeze({
    kind: "dataExported",
    required: Object.freeze(["kind", "revision", "path", "format", "shape"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "runnableScript",
    required: Object.freeze(["kind", "revision", "code"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "sessionClosed",
    required: Object.freeze(["kind", "sessionId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "progress",
    required: Object.freeze(["kind", "stage", "message"]),
    optional: Object.freeze(["completed", "total"])
  }),
  Object.freeze({
    kind: "cancelled",
    required: Object.freeze(["kind", "targetRequestId"]),
    optional: Object.freeze(["viewRequestId"])
  }),
  Object.freeze({
    kind: "error",
    required: Object.freeze(["kind", "code", "message", "recoverable"]),
    optional: Object.freeze(["detail", "sessionId", "viewRequestId"])
  })
]) satisfies readonly OpenWranglerResponseShape[];

export interface RRuntimeRequestShape {
  readonly kind: RRuntimeRequest["kind"];
  readonly required: readonly string[];
  readonly optional: readonly string[];
}

export const rRuntimeRequestShapes = Object.freeze([
  Object.freeze({
    kind: "listExcelSheets",
    required: Object.freeze(["kind", "sessionId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "openSession",
    required: Object.freeze(["kind", "sessionId", "variableName", "library", "page"]),
    optional: Object.freeze(["cloneFromSessionId", "cloneFromRevision"])
  }),
  Object.freeze({
    kind: "getPage",
    required: Object.freeze(["kind", "sessionId", "page"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "beginSummary",
    required: Object.freeze(["kind", "sessionId", "summaryId", "columns", "view"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "continueSummary",
    required: Object.freeze(["kind", "sessionId", "summaryId", "revision"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "closeSummary",
    required: Object.freeze(["kind", "sessionId", "summaryId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "beginDatasetStats",
    required: Object.freeze(["kind", "sessionId", "statsId", "view"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "continueDatasetStats",
    required: Object.freeze(["kind", "sessionId", "statsId", "revision"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "closeDatasetStats",
    required: Object.freeze(["kind", "sessionId", "statsId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "getSummary",
    required: Object.freeze(["kind", "sessionId", "columns", "view"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "getDatasetStats",
    required: Object.freeze(["kind", "sessionId", "view"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "getColumnValues",
    required: Object.freeze(["kind", "sessionId", "column", "view", "search", "limit"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "describeLookupFile",
    required: Object.freeze(["kind", "sessionId", "file"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "findCells",
    required: Object.freeze([
      "kind",
      "sessionId",
      "view",
      "query",
      "matchCase",
      "wholeCell",
      "direction",
      "columns",
      "from",
      "includeFrom",
      "includePosition"
    ]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "previewStep",
    required: Object.freeze(["kind", "sessionId", "revision", "step", "page"]),
    optional: Object.freeze(["replaceStepId"])
  }),
  Object.freeze({
    kind: "redoStep",
    required: Object.freeze(["kind", "sessionId", "revision", "expectedStepId", "page"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "applyDraft",
    required: Object.freeze(["kind", "sessionId", "revision", "page"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "discardDraft",
    required: Object.freeze(["kind", "sessionId", "revision", "page"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "undoStep",
    required: Object.freeze(["kind", "sessionId", "revision", "page"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "inspectStepInfo",
    required: Object.freeze(["kind", "sessionId", "revision", "stepId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "inspectStepPage",
    required: Object.freeze(["kind", "sessionId", "revision", "stepId", "side", "page"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "generateRunnableScript",
    required: Object.freeze(["kind", "sessionId", "revision"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "exportData",
    required: Object.freeze(["kind", "sessionId", "revision", "exportId", "options"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "readDataExport",
    required: Object.freeze(["kind", "sessionId", "revision", "exportId", "offset", "limit"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "closeDataExport",
    required: Object.freeze(["kind", "sessionId", "revision", "exportId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "closeSession",
    required: Object.freeze(["kind", "sessionId"]),
    optional: Object.freeze([])
  })
]) satisfies readonly RRuntimeRequestShape[];

export interface RRuntimeResponseShape {
  readonly kind: RRuntimeResponse["kind"];
  readonly required: readonly string[];
  readonly optional: readonly string[];
}

export const rRuntimeResponseShapes = Object.freeze([
  Object.freeze({
    kind: "summaryPending",
    required: Object.freeze(["kind", "sessionId", "summaryId", "revision"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "summaryComplete",
    required: Object.freeze(["kind", "sessionId", "summaryId", "revision", "summaries"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "summaryClosed",
    required: Object.freeze(["kind", "sessionId", "summaryId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "datasetStatsPending",
    required: Object.freeze(["kind", "sessionId", "statsId", "revision"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "datasetStatsComplete",
    required: Object.freeze(["kind", "sessionId", "statsId", "revision", "totalRows", "stats"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "datasetStatsClosed",
    required: Object.freeze(["kind", "sessionId", "statsId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "excelSheets",
    required: Object.freeze(["kind", "sessionId", "sheets"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "page",
    required: Object.freeze(["kind", "sessionId", "page"]),
    optional: Object.freeze(["exportFormats", "library"])
  }),
  Object.freeze({
    kind: "closed",
    required: Object.freeze(["kind", "sessionId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "summary",
    required: Object.freeze(["kind", "sessionId", "summaries"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "datasetStats",
    required: Object.freeze(["kind", "sessionId", "totalRows", "stats"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "columnValues",
    required: Object.freeze(["kind", "sessionId", "column", "values", "hasMore"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "lookupFileDescribed",
    required: Object.freeze(["kind", "sessionId", "columns", "rowCount"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "cellsFound",
    required: Object.freeze(["kind", "sessionId", "matchCount"]),
    optional: Object.freeze(["match"])
  }),
  Object.freeze({
    kind: "stepPreview",
    required: Object.freeze(["kind", "sessionId", "revision", "page", "diff", "code"]),
    optional: Object.freeze(["remainingMissingCells", "retainedStep", "effectiveView"])
  }),
  Object.freeze({
    kind: "planUpdated",
    required: Object.freeze(["kind", "sessionId", "action", "revision", "page", "code"]),
    optional: Object.freeze(["diff", "remainingMissingCells", "retainedStep", "effectiveView"])
  }),
  Object.freeze({
    kind: "stepInspectionPage",
    required: Object.freeze(["kind", "sessionId", "revision", "stepId", "stepIndex", "side", "page"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "stepInspectionInfo",
    required: Object.freeze(["kind", "sessionId", "revision", "stepId", "stepIndex", "code"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "runnableScript",
    required: Object.freeze(["kind", "sessionId", "revision", "code"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "dataExported",
    required: Object.freeze(["kind", "sessionId", "revision", "exportId", "format", "rows", "columns", "bytes"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "dataExportChunk",
    required: Object.freeze(["kind", "sessionId", "revision", "exportId", "offset", "bytes", "data"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "dataExportClosed",
    required: Object.freeze(["kind", "sessionId", "revision", "exportId"]),
    optional: Object.freeze([])
  }),
  Object.freeze({
    kind: "error",
    required: Object.freeze(["kind", "code", "message", "recoverable"]),
    optional: Object.freeze(["requirements", "sessionId"])
  })
]) satisfies readonly RRuntimeResponseShape[];
