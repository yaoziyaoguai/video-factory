// 运行时校验用的唯一 Schema 来源副本；由 contracts/agent/v1/verify.mjs 生成，勿手改。
export const contractsSchema: Record<string, unknown> = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://frame.invalid/contracts/v1/payloads",
  "title": "Frame contract payloads 0.1.77",
  "$defs": {
    "FreeServiceSettings": {
      "oneOf": [
        {
          "$ref": "#/$defs/PexelsSettings"
        },
        {
          "$ref": "#/$defs/KeyedMaterialSettings"
        },
        {
          "$ref": "#/$defs/KeylessMaterialSettings"
        },
        {
          "$ref": "#/$defs/NewsNowSettings"
        },
        {
          "$ref": "#/$defs/EdgeTtsSettings"
        }
      ]
    },
    "FreeServiceSettingsDirectory": {
      "type": "object",
      "description": "全部免费服务（15 项）的当前配置快照；数组顺序固定为 pexels、pixabay、unsplash、coverr、wikimedia、nasa、met、cleveland、archive、freetouse、incompetech、douyin-music、tiktok-sounds、newsnow、edge-tts。单项形状与单服务读取一致，不含 Key 明文。",
      "properties": {
        "services": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/FreeServiceSettings"
          },
          "minItems": 15,
          "maxItems": 15
        }
      },
      "required": [
        "services"
      ],
      "additionalProperties": false
    },
    "Id": {
      "type": "string",
      "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$"
    },
    "Digest": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "Cursor": {
      "type": "string",
      "minLength": 1,
      "maxLength": 512
    },
    "MaterialCandidate": {
      "type": "object",
      "properties": {
        "candidateId": {
          "$ref": "#/$defs/Id"
        },
        "provider": {
          "$ref": "#/$defs/MaterialProvider"
        },
        "providerAssetId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "kind": {
          "type": "string",
          "enum": [
            "image",
            "video",
            "audio"
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        },
        "sourceUrl": {
          "type": "string",
          "minLength": 8,
          "maxLength": 2048
        },
        "creatorName": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            {
              "type": "null"
            }
          ]
        },
        "creatorUrl": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 8,
              "maxLength": 2048
            },
            {
              "type": "null"
            }
          ]
        },
        "previewUrl": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 8,
              "maxLength": 2048
            },
            {
              "type": "null"
            }
          ]
        },
        "width": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 100000
            },
            {
              "type": "null"
            }
          ]
        },
        "height": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 100000
            },
            {
              "type": "null"
            }
          ]
        },
        "dimensionsKind": {
          "type": "string",
          "enum": [
            "source",
            "download"
          ],
          "description": "width/height 的语义：source 为来源原作，download 为当前可采用变体。旧批次缺省时仅在已有提供方事实能证明含义时标注，不把未知尺寸当作实际采用尺寸。"
        },
        "durationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 86400000
            },
            {
              "type": "null"
            }
          ]
        },
        "licenseUrl": {
          "type": "string",
          "minLength": 8,
          "maxLength": 2048
        },
        "licenseName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        },
        "attributionText": {
          "type": "string",
          "minLength": 1,
          "maxLength": 3000
        },
        "usageScope": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "licenseVersion": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            {
              "type": "null"
            }
          ]
        },
        "vocalKind": {
          "type": "string",
          "enum": [
            "instrumental",
            "song",
            "unknown"
          ]
        },
        "lyricsLanguage": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "candidateId",
        "provider",
        "providerAssetId",
        "kind",
        "title",
        "sourceUrl",
        "creatorName",
        "creatorUrl",
        "previewUrl",
        "width",
        "height",
        "durationMs",
        "licenseUrl"
      ],
      "additionalProperties": false
    },
    "MaterialSearchResult": {
      "type": "object",
      "properties": {
        "results": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/MaterialCandidate"
          },
          "minItems": 0,
          "maxItems": 10
        },
        "retrievedAt": {
          "$ref": "#/$defs/Time"
        },
        "batchId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "results",
        "retrievedAt",
        "batchId"
      ],
      "additionalProperties": false
    },
    "MaterialImportResult": {
      "type": "object",
      "properties": {
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        },
        "mimeType": {
          "$ref": "#/$defs/UploadMime"
        },
        "durationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 86400000
            },
            {
              "type": "null"
            }
          ]
        },
        "provenance": {
          "$ref": "#/$defs/MediaProvenance"
        },
        "dimensions": {
          "type": "object",
          "properties": {
            "width": {
              "type": "integer",
              "minimum": 1,
              "maximum": 100000
            },
            "height": {
              "type": "integer",
              "minimum": 1,
              "maximum": 100000
            }
          },
          "required": [
            "width",
            "height"
          ],
          "additionalProperties": false,
          "description": "首次采用时探测到的实际文件像素；重复采用返回同一次测量。旧记录没有实测值时省略，不采用候选原作尺寸推算。"
        }
      },
      "required": [
        "blobId",
        "digest",
        "mimeType",
        "durationMs",
        "provenance"
      ],
      "additionalProperties": false
    },
    "MediaProvenance": {
      "type": "object",
      "properties": {
        "provider": {
          "anyOf": [
            {
              "$ref": "#/$defs/MaterialProvider"
            },
            {
              "type": "string",
              "const": "user_upload"
            }
          ]
        },
        "assetId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "sourceUrl": {
          "type": "string",
          "minLength": 8,
          "maxLength": 2048
        },
        "creatorName": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            {
              "type": "null"
            }
          ]
        },
        "creatorUrl": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 8,
              "maxLength": 2048
            },
            {
              "type": "null"
            }
          ]
        },
        "licenseUrl": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 8,
              "maxLength": 2048
            },
            {
              "type": "null"
            }
          ]
        },
        "acquiredAt": {
          "$ref": "#/$defs/Time"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        },
        "licenseName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        },
        "attributionText": {
          "type": "string",
          "minLength": 1,
          "maxLength": 3000
        },
        "usageScope": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "licenseVersion": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "provider",
        "assetId",
        "sourceUrl",
        "creatorName",
        "creatorUrl",
        "licenseUrl",
        "acquiredAt"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "provider": {
                "type": "string",
                "const": "user_upload"
              }
            }
          },
          "then": {
            "properties": {
              "licenseUrl": {
                "type": "null"
              }
            }
          },
          "else": {
            "properties": {
              "licenseUrl": {
                "type": "string",
                "minLength": 8,
                "maxLength": 2048
              }
            }
          }
        }
      ]
    },
    "MediaReferenceContent": {
      "type": "object",
      "properties": {
        "format": {
          "const": "media_reference",
          "type": "string"
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "format",
        "blobId"
      ],
      "additionalProperties": false
    },
    "NewsNowSettings": {
      "type": "object",
      "properties": {
        "serviceId": {
          "const": "newsnow",
          "type": "string"
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        },
        "endpoint": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 8,
              "maxLength": 2048
            },
            {
              "type": "null"
            }
          ]
        },
        "sourceIds": {
          "type": "array",
          "items": {
            "type": "string",
            "pattern": "^[A-Za-z0-9_-]{1,80}$"
          },
          "minItems": 0,
          "maxItems": 5,
          "uniqueItems": true
        },
        "topics": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 80
          },
          "minItems": 0,
          "maxItems": 10,
          "uniqueItems": true
        }
      },
      "required": [
        "serviceId",
        "revision",
        "enabled",
        "endpoint",
        "sourceIds",
        "topics"
      ],
      "additionalProperties": false
    },
    "SaveNewsNowSettings": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        },
        "endpoint": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 8,
              "maxLength": 2048
            },
            {
              "type": "null"
            }
          ]
        },
        "sourceIds": {
          "type": "array",
          "items": {
            "type": "string",
            "pattern": "^[A-Za-z0-9_-]{1,80}$"
          },
          "minItems": 0,
          "maxItems": 5,
          "uniqueItems": true
        },
        "topics": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 80
          },
          "minItems": 0,
          "maxItems": 10,
          "uniqueItems": true
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "enabled",
        "endpoint",
        "sourceIds",
        "topics"
      ],
      "additionalProperties": false
    },
    "SpeechBoundary": {
      "type": "object",
      "properties": {
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "offsetMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "durationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 86400000
        }
      },
      "required": [
        "text",
        "offsetMs",
        "durationMs"
      ],
      "additionalProperties": false
    },
    "DubbedSpeechMeta": {
      "type": "object",
      "description": "免费配音（edge-tts）生成的语音元数据；边界毫秒相对该音频修订起点，已对应生成语速 rate。当前时间线 cue 为源边界加 narration.timelineStartMs，不再次按 rate 缩放。granularity=none 表示本次没有返回任何边界事件。",
      "properties": {
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 20000
        },
        "voice": {
          "type": "string",
          "pattern": "^[a-z]{2}-[A-Za-z]{2}-[A-Za-z0-9]{1,64}$"
        },
        "rate": {
          "type": "string",
          "pattern": "^[+-]\\d{1,3}%$"
        },
        "granularity": {
          "enum": [
            "word",
            "sentence",
            "none"
          ],
          "type": "string"
        },
        "boundaries": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/SpeechBoundary"
          },
          "minItems": 0,
          "maxItems": 20000
        }
      },
      "required": [
        "text",
        "voice",
        "rate",
        "granularity",
        "boundaries"
      ],
      "additionalProperties": false
    },
    "EdgeTtsSettings": {
      "type": "object",
      "properties": {
        "serviceId": {
          "const": "edge-tts",
          "type": "string"
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        },
        "voice": {
          "type": "string",
          "pattern": "^[a-z]{2}-[A-Za-z]{2}-[A-Za-z0-9]{1,64}$"
        },
        "isDefault": {
          "type": "boolean"
        }
      },
      "required": [
        "serviceId",
        "revision",
        "enabled",
        "voice"
      ],
      "additionalProperties": false
    },
    "SaveEdgeTtsSettings": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        },
        "voice": {
          "type": "string",
          "pattern": "^[a-z]{2}-[A-Za-z]{2}-[A-Za-z0-9]{1,64}$"
        },
        "isDefault": {
          "type": "boolean"
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "enabled",
        "voice"
      ],
      "additionalProperties": false
    },
    "ToolDubFree": {
      "type": "object",
      "properties": {
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 20000
        },
        "voice": {
          "type": "string",
          "pattern": "^[a-z]{2}-[A-Za-z]{2}-[A-Za-z0-9]{1,64}$"
        },
        "rate": {
          "type": "string",
          "pattern": "^[+-]\\d{1,3}%$",
          "description": "语速，如 +10% 或 -5%；省略为 +0%。"
        },
        "workId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "text"
      ],
      "additionalProperties": false
    },
    "DubFreeResult": {
      "type": "object",
      "properties": {
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "durationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 86400000
        },
        "granularity": {
          "enum": [
            "word",
            "sentence",
            "none"
          ],
          "type": "string"
        },
        "boundaryCount": {
          "type": "integer",
          "minimum": 0,
          "maximum": 20000
        },
        "voice": {
          "type": "string",
          "pattern": "^[a-z]{2}-[A-Za-z]{2}-[A-Za-z0-9]{1,64}$"
        },
        "rate": {
          "type": "string",
          "pattern": "^[+-]\\d{1,3}%$"
        },
        "subtitle": {
          "$ref": "#/$defs/RevisionRef"
        }
      },
      "required": [
        "artifactId",
        "revisionId",
        "durationMs",
        "granularity",
        "boundaryCount",
        "voice",
        "rate"
      ],
      "additionalProperties": false
    },
    "PexelsSettings": {
      "type": "object",
      "properties": {
        "serviceId": {
          "const": "pexels",
          "type": "string"
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        },
        "credentialConfigured": {
          "type": "boolean"
        },
        "endpoint": {
          "const": "https://api.pexels.com/v1",
          "type": "string"
        },
        "writeUnavailableReason": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 300
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "serviceId",
        "revision",
        "enabled",
        "credentialConfigured",
        "endpoint",
        "writeUnavailableReason"
      ],
      "additionalProperties": false
    },
    "SavePexelsSettings": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        },
        "apiKey": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 4096,
              "writeOnly": true
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "enabled",
        "apiKey"
      ],
      "additionalProperties": false
    },
    "SaveFreeServiceSettings": {
      "oneOf": [
        {
          "$ref": "#/$defs/SavePexelsSettings"
        },
        {
          "$ref": "#/$defs/SaveKeylessServiceSettings"
        },
        {
          "$ref": "#/$defs/SaveNewsNowSettings"
        },
        {
          "$ref": "#/$defs/SaveEdgeTtsSettings"
        }
      ]
    },
    "SaveFreeServiceSettingsReceipt": {
      "type": "object",
      "properties": {
        "settings": {
          "oneOf": [
            {
              "$ref": "#/$defs/PexelsSettings"
            },
            {
              "$ref": "#/$defs/KeyedMaterialSettings"
            },
            {
              "$ref": "#/$defs/KeylessMaterialSettings"
            },
            {
              "$ref": "#/$defs/NewsNowSettings"
            },
            {
              "$ref": "#/$defs/EdgeTtsSettings"
            }
          ]
        },
        "replayed": {
          "type": "boolean"
        }
      },
      "required": [
        "settings",
        "replayed"
      ],
      "additionalProperties": false
    },
    "Time": {
      "type": "string",
      "format": "date-time"
    },
    "Money": {
      "type": "object",
      "properties": {
        "currency": {
          "const": "CNY",
          "type": "string"
        },
        "amountMinor": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "currency",
        "amountMinor"
      ],
      "additionalProperties": false
    },
    "RevisionRef": {
      "type": "object",
      "properties": {
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "artifactId",
        "revisionId"
      ],
      "additionalProperties": false
    },
    "ProposalRef": {
      "type": "object",
      "properties": {
        "proposalId": {
          "$ref": "#/$defs/Id"
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        }
      },
      "required": [
        "proposalId",
        "digest"
      ],
      "additionalProperties": false
    },
    "Target": {
      "type": "object",
      "properties": {
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "segment": {
          "type": "object",
          "properties": {
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "segmentId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "runId",
            "segmentId"
          ],
          "additionalProperties": false,
          "description": "用户正在讨论的那次运行片段；artifact/revision 仍指向当前要修改的方案草稿。work、run 与段对应性在入口核对一次。"
        }
      },
      "required": [
        "artifactId",
        "revisionId",
        "workId"
      ],
      "additionalProperties": false
    },
    "ErrorCode": {
      "type": "string",
      "enum": [
        "INVALID_INPUT",
        "UNAUTHENTICATED",
        "FORBIDDEN",
        "NOT_FOUND",
        "STALE_REVISION",
        "IDEMPOTENCY_CONFLICT",
        "DELIVERY_CLOSED",
        "RUN_BUSY",
        "AUTHORIZATION_REQUIRED",
        "PROPOSAL_STALE",
        "BUDGET_INSUFFICIENT",
        "CAPABILITY_UNAVAILABLE",
        "QUEUE_FULL",
        "CURSOR_EXPIRED",
        "REQUEST_NOT_RUNNING",
        "TEMPORARILY_UNAVAILABLE",
        "TARGET_SCOPE_MISMATCH",
        "MEDIA_ARCHIVED",
        "BUDGET_LIMIT_EXCEEDED"
      ]
    },
    "Error": {
      "type": "object",
      "properties": {
        "code": {
          "$ref": "#/$defs/ErrorCode"
        },
        "message": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1200
        },
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "retryAction": {
          "type": "string",
          "enum": [
            "none",
            "reauthenticate",
            "reload",
            "same_command",
            "wait"
          ]
        },
        "currentRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "code",
        "message",
        "requestId",
        "retryAction",
        "currentRevisionId"
      ],
      "additionalProperties": false
    },
    "MediaOutboundPolicy": {
      "type": "string",
      "enum": [
        "allow_bound_model",
        "local_only"
      ],
      "default": "allow_bound_model",
      "description": "结构化媒体出站隐私策略。allow_bound_model 允许当轮用户挂载、UI 作品库勾选与本会话作品自身产出的媒体发往绑定模型；local_only 物理禁止任何媒体字节（含上传首图、历史图像、抽帧与转写）外发至云端模型。"
    },
    "Conversation": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        },
        "mediaOutboundPolicy": {
          "$ref": "#/$defs/MediaOutboundPolicy"
        }
      },
      "required": [
        "id",
        "title",
        "revision",
        "updatedAt"
      ],
      "additionalProperties": false
    },
    "CreateConversation": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64
        }
      },
      "required": [
        "commandId",
        "title"
      ],
      "additionalProperties": false
    },
    "RenameConversation": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "commandId",
        "title",
        "expectedRevision"
      ],
      "additionalProperties": false
    },
    "ReviewContext": {
      "type": "object",
      "description": "本条消息指向的视频创作与审阅组；只表达该消息的归属，不是全局活动作品状态。明确继续按钮额外携带 itemId 与 source 绑定当前已认可的准确来源。",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "groupId": {
          "$ref": "#/$defs/Id"
        },
        "intent": {
          "type": "string",
          "const": "continue",
          "description": "仅明确继续按钮设置；携带准确 itemId 与 source 时按实际来源校验与合并，不吞并异版或普通新指令。"
        },
        "itemId": {
          "$ref": "#/$defs/Id",
          "description": "明确继续按钮绑定的审阅事项 ID，必须与 intent=continue 及 source 同进同出。"
        },
        "source": {
          "$ref": "#/$defs/ContentSourceInput",
          "description": "明确继续按钮绑定的当前已认可准确来源（修订或原消息），服务端在受理、领取及产生副作用前核对。"
        },
        "supersedesCommandId": {
          "$ref": "#/$defs/Id",
          "description": "可选：经只读核对未查到回执后，由新版继续请求在同一事务内宣告取代的旧继续命令 ID，防止旧 POST 迟到造成重复受理。"
        }
      },
      "required": [
        "workId",
        "groupId"
      ],
      "dependentRequired": {
        "itemId": [
          "intent",
          "source"
        ],
        "source": [
          "intent",
          "itemId"
        ],
        "supersedesCommandId": [
          "intent",
          "itemId",
          "source"
        ]
      },
      "additionalProperties": false
    },
    "MessageInput": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "text": {
          "type": "string",
          "minLength": 0,
          "maxLength": 32000
        },
        "target": {
          "anyOf": [
            {
              "$ref": "#/$defs/Target"
            },
            {
              "type": "null"
            }
          ]
        },
        "skillId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "proposalRef": {
          "anyOf": [
            {
              "$ref": "#/$defs/ProposalRef"
            },
            {
              "type": "null"
            }
          ]
        },
        "mode": {
          "type": "string",
          "enum": [
            "new",
            "steer"
          ]
        },
        "steerRequestId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "reviewConfirmation": {
          "anyOf": [
            {
              "$ref": "#/$defs/ReviewConfirmation"
            },
            {
              "type": "null"
            }
          ]
        },
        "librarySelections": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibrarySelection"
          },
          "minItems": 0,
          "maxItems": 24
        },
        "reviewContext": {
          "anyOf": [
            {
              "$ref": "#/$defs/ReviewContext"
            },
            {
              "type": "null"
            }
          ]
        },
        "uploads": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 24,
          "uniqueItems": true
        },
        "mediaOutboundPolicy": {
          "$ref": "#/$defs/MediaOutboundPolicy"
        }
      },
      "required": [
        "commandId",
        "text",
        "target",
        "skillId",
        "proposalRef",
        "mode",
        "steerRequestId"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "mode": {
                "const": "steer"
              }
            }
          },
          "then": {
            "properties": {
              "steerRequestId": {
                "$ref": "#/$defs/Id"
              },
              "proposalRef": {
                "type": "null"
              }
            }
          },
          "else": {
            "properties": {
              "steerRequestId": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "proposalRef": {
                "type": "object"
              }
            }
          },
          "then": {
            "properties": {
              "target": {
                "type": "null"
              },
              "skillId": {
                "type": "null"
              },
              "mode": {
                "const": "new"
              },
              "steerRequestId": {
                "type": "null"
              },
              "librarySelections": {
                "type": "array",
                "maxItems": 0
              },
              "reviewConfirmation": {
                "type": "null"
              },
              "reviewContext": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "reviewConfirmation": {
                "type": "object"
              }
            },
            "required": [
              "reviewConfirmation"
            ]
          },
          "then": {
            "properties": {
              "mode": {
                "type": "string",
                "const": "new"
              },
              "steerRequestId": {
                "type": "null"
              },
              "proposalRef": {
                "type": "null"
              },
              "target": {
                "type": "null"
              },
              "librarySelections": {
                "type": "array",
                "maxItems": 0
              },
              "reviewContext": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "reviewContext": {
                "type": "object"
              }
            },
            "required": [
              "reviewContext"
            ]
          },
          "then": {
            "properties": {
              "target": {
                "type": "null"
              },
              "proposalRef": {
                "type": "null"
              },
              "reviewConfirmation": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "reviewConfirmation": {
                "type": "object",
                "properties": {
                  "action": {
                    "not": {
                      "type": "string",
                      "const": "approve_and_continue"
                    }
                  }
                },
                "required": [
                  "action"
                ]
              }
            },
            "required": [
              "reviewConfirmation"
            ]
          },
          "then": {
            "properties": {
              "skillId": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "required": [
              "reviewContext"
            ],
            "properties": {
              "reviewContext": {
                "type": "object",
                "required": [
                  "intent"
                ],
                "properties": {
                  "intent": {
                    "const": "continue"
                  }
                }
              }
            }
          },
          "then": {
            "properties": {
              "mode": {
                "const": "new"
              },
              "librarySelections": {
                "maxItems": 0,
                "type": "array"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "uploads": {
                "type": "array",
                "minItems": 1
              }
            },
            "required": [
              "uploads"
            ]
          },
          "then": {
            "properties": {
              "mode": {
                "type": "string",
                "const": "new"
              },
              "proposalRef": {
                "type": "null"
              },
              "reviewConfirmation": {
                "type": "null"
              }
            }
          },
          "else": {
            "properties": {
              "text": {
                "type": "string",
                "minLength": 1,
                "maxLength": 32000
              }
            }
          }
        }
      ]
    },
    "Message": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "requestId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "role": {
          "type": "string",
          "enum": [
            "user",
            "assistant",
            "system_notice"
          ]
        },
        "text": {
          "type": "string",
          "maxLength": 64000
        },
        "state": {
          "type": "string",
          "enum": [
            "queued",
            "running",
            "completed",
            "stopped",
            "failed"
          ]
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "target": {
          "anyOf": [
            {
              "$ref": "#/$defs/Target"
            },
            {
              "type": "null"
            }
          ]
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "references": {
          "$ref": "#/$defs/MessageReferences"
        },
        "kind": {
          "type": "string",
          "enum": [
            "chat",
            "feedback",
            "notice"
          ]
        },
        "feedback": {
          "anyOf": [
            {
              "$ref": "#/$defs/FeedbackNote"
            },
            {
              "type": "null"
            }
          ]
        },
        "createdSequence": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991,
          "description": "服务端分配的会话内不可变创建顺序；只用于显示排序，不是 SSE 游标。"
        },
        "librarySelections": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibrarySelection"
          },
          "minItems": 0,
          "maxItems": 24
        },
        "reviewContext": {
          "anyOf": [
            {
              "$ref": "#/$defs/ReviewContext"
            },
            {
              "type": "null"
            }
          ]
        },
        "execution": {
          "anyOf": [
            {
              "$ref": "#/$defs/RequestExecution"
            },
            {
              "type": "null"
            }
          ],
          "description": "该条原始用户请求的执行记录；旧消息未采集时为空或省略。"
        },
        "uploads": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/UploadAttachment"
          },
          "minItems": 0,
          "maxItems": 24
        }
      },
      "required": [
        "id",
        "requestId",
        "role",
        "text",
        "state",
        "revision",
        "target",
        "createdAt",
        "references",
        "kind",
        "feedback",
        "createdSequence",
        "librarySelections"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "kind": {
                "const": "feedback"
              }
            }
          },
          "then": {
            "properties": {
              "feedback": {
                "$ref": "#/$defs/FeedbackNote"
              },
              "role": {
                "const": "user"
              },
              "requestId": {
                "type": "null"
              },
              "state": {
                "const": "completed"
              }
            }
          },
          "else": {
            "if": {
              "properties": {
                "kind": {
                  "const": "chat"
                },
                "role": {
                  "const": "user"
                }
              }
            },
            "then": {},
            "else": {
              "properties": {
                "feedback": {
                  "type": "null"
                }
              }
            }
          }
        }
      ]
    },
    "RequestReceipt": {
      "type": "object",
      "properties": {
        "receiptId": {
          "$ref": "#/$defs/Id"
        },
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "messageId": {
          "$ref": "#/$defs/Id"
        },
        "state": {
          "type": "string",
          "enum": [
            "queued",
            "running",
            "completed",
            "stopped",
            "failed"
          ]
        },
        "replayed": {
          "type": "boolean"
        },
        "runId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "mediaOutboundPolicy": {
          "$ref": "#/$defs/MediaOutboundPolicy"
        }
      },
      "required": [
        "receiptId",
        "requestId",
        "messageId",
        "state",
        "replayed",
        "runId"
      ],
      "additionalProperties": false
    },
    "StopRequest": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "commandId"
      ],
      "additionalProperties": false
    },
    "ArtifactHead": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "kind": {
          "type": "string",
          "enum": [
            "prompt",
            "script",
            "analysis",
            "video",
            "image",
            "audio",
            "project",
            "file"
          ]
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "revisionNumber": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        },
        "standaloneApproval": {
          "type": "object",
          "readOnly": true,
          "description": "仅独立 script 的真实认可投影；认可 revisionId 可早于当前 head，读取该版沿用 read_artifact。",
          "properties": {
            "confirmationId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            },
            "approvedAt": {
              "$ref": "#/$defs/Time"
            }
          },
          "required": [
            "confirmationId",
            "revisionId",
            "approvedAt"
          ],
          "additionalProperties": false
        }
      },
      "required": [
        "id",
        "title",
        "kind",
        "revisionId",
        "revisionNumber",
        "workId",
        "updatedAt"
      ],
      "additionalProperties": false
    },
    "MarkdownSection": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64000,
          "description": "该段正文；段落级长度受完整正文总量约束，不是每段各 64000。"
        },
        "sourceSectionIds": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "minItems": 1,
          "maxItems": 24,
          "description": "仅 plan 稿段落使用：指向它准确 source 内容修订的段落 id；内容稿段落不得携带。无对应内容段落的补画面段可省略，不捏造引用。"
        }
      },
      "required": [
        "id",
        "title",
        "text"
      ],
      "additionalProperties": false
    },
    "ImageMime": {
      "type": "string",
      "enum": [
        "image/png",
        "image/jpeg",
        "image/webp"
      ]
    },
    "ImageAspectRatio": {
      "type": "string",
      "enum": [
        "16:9",
        "9:16",
        "1:1",
        "3:4",
        "4:3"
      ]
    },
    "ImageSetItem": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "itemId",
        "blobId",
        "mimeType",
        "width",
        "height"
      ],
      "properties": {
        "itemId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64,
          "pattern": "^[A-Za-z0-9_-]+$"
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "mimeType": {
          "$ref": "#/$defs/ImageMime"
        },
        "width": {
          "type": "integer",
          "minimum": 1,
          "maximum": 8192
        },
        "height": {
          "type": "integer",
          "minimum": 1,
          "maximum": 8192
        },
        "caption": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 300
            },
            {
              "type": "null"
            }
          ]
        },
        "sourceRevision": {
          "anyOf": [
            {
              "$ref": "#/$defs/RevisionRef"
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "ImageSetContent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "format",
        "items"
      ],
      "properties": {
        "format": {
          "type": "string",
          "const": "image_set"
        },
        "aspectRatio": {
          "$ref": "#/$defs/ImageAspectRatio"
        },
        "items": {
          "type": "array",
          "minItems": 1,
          "maxItems": 35,
          "items": {
            "$ref": "#/$defs/ImageSetItem"
          }
        }
      }
    },
    "MarkdownEmbeddedMediaItem": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "slotKey",
        "artifactId",
        "revisionId",
        "blobId",
        "mimeType"
      ],
      "properties": {
        "slotKey": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64,
          "pattern": "^[A-Za-z0-9_-]+$"
        },
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "mimeType": {
          "$ref": "#/$defs/ImageMime"
        },
        "width": {
          "type": "integer",
          "minimum": 1,
          "maximum": 100000
        },
        "height": {
          "type": "integer",
          "minimum": 1,
          "maximum": 100000
        },
        "caption": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 300
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "MarkdownContent": {
      "type": "object",
      "properties": {
        "format": {
          "const": "markdown",
          "type": "string"
        },
        "text": {
          "type": "string",
          "minLength": 0,
          "maxLength": 64000,
          "description": "无 sections 时为完整正文（非空）；有 sections 时只写全局说明，可为空。完整正文＝全局说明＋有序段落＋旁白，总量 64000 字符在交付边界核对。"
        },
        "narrationText": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1000,
          "description": "可选的整条逐字旁白。带独立配音的视频方案用此字段唯一保存朗读原句；正文和镜头段只描述声音安排。制作实际朗读输入必须逐字相同，换词须交付新方案，不能让旧方案绑定新台词。普通文稿、Prompt 和独立配音保持原语义。"
        },
        "sections": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/MarkdownSection"
          },
          "minItems": 1,
          "maxItems": 24,
          "description": "可选有序段落；段 id 在同一稿件后续修订保留、重排只改顺序。段 id 唯一性及 sourceSectionIds 对应性在交付边界核对一次。"
        },
        "embeddedMedia": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/MarkdownEmbeddedMediaItem"
          },
          "maxItems": 64,
          "description": "可选会话配图绑定列表；正文中通过 ![图注](frame-media://<slotKey>) 引用本会话图片修订及 blob。"
        }
      },
      "required": [
        "format",
        "text"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "required": [
              "sections"
            ],
            "properties": {
              "sections": {}
            }
          },
          "then": {
            "properties": {
              "text": {
                "type": "string",
                "minLength": 0
              }
            }
          },
          "else": {
            "properties": {
              "text": {
                "type": "string",
                "minLength": 1
              }
            }
          }
        }
      ]
    },
    "MediaContent": {
      "type": "object",
      "properties": {
        "format": {
          "const": "media",
          "type": "string"
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "mimeType": {
          "$ref": "#/$defs/UploadMime"
        },
        "durationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 86400000
            },
            {
              "type": "null"
            }
          ]
        },
        "sources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/MediaProvenance"
          },
          "minItems": 0,
          "maxItems": 64,
          "description": "按(provider,assetId)去重的素材来源；旧记录缺省视为空。"
        },
        "dub": {
          "$ref": "#/$defs/DubbedSpeechMeta"
        },
        "upload": {
          "$ref": "#/$defs/UploadFacts"
        },
        "subtitles": {
          "$ref": "#/$defs/RenderSubtitles"
        }
      },
      "required": [
        "format",
        "blobId",
        "mimeType",
        "durationMs"
      ],
      "additionalProperties": false
    },
    "FileContent": {
      "type": "object",
      "description": "作品库选材带入的二进制或未知类型文件：按原字节共享 blob，仅提供下载，不在客户端解释或执行；path 为来源工程内的原相对路径，mimeType 不限媒体枚举。",
      "properties": {
        "format": {
          "type": "string",
          "const": "file"
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "mimeType": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        },
        "path": {
          "$ref": "#/$defs/RelativeProjectPath"
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 0
        }
      },
      "required": [
        "format",
        "blobId",
        "mimeType",
        "path"
      ],
      "additionalProperties": false
    },
    "ArtifactRevision": {
      "type": "object",
      "properties": {
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "revisionNumber": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "baseRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "requestId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "runId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        },
        "content": {
          "oneOf": [
            {
              "$ref": "#/$defs/MarkdownContent"
            },
            {
              "$ref": "#/$defs/MediaContent"
            },
            {
              "$ref": "#/$defs/ImageSetContent"
            },
            {
              "$ref": "#/$defs/CreativeProjectContent"
            },
            {
              "$ref": "#/$defs/FileContent"
            },
            {
              "$ref": "#/$defs/SubtitleTrack"
            }
          ]
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "creationBinding": {
          "anyOf": [
            {
              "$ref": "#/$defs/CreationBinding"
            },
            {
              "type": "null"
            }
          ]
        },
        "archivedAt": {
          "type": "string",
          "format": "date-time",
          "description": "本修订引用的媒体已归档时返回。修订的文本、摘要、来源与审阅历史保留。"
        }
      },
      "required": [
        "artifactId",
        "revisionId",
        "revisionNumber",
        "baseRevisionId",
        "requestId",
        "runId",
        "digest",
        "content",
        "createdAt"
      ],
      "additionalProperties": false
    },
    "FeedbackInput": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "target": {
          "$ref": "#/$defs/Target"
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 8000
        }
      },
      "required": [
        "commandId",
        "target",
        "text"
      ],
      "additionalProperties": false
    },
    "FeedbackReceipt": {
      "type": "object",
      "properties": {
        "target": {
          "anyOf": [
            {
              "$ref": "#/$defs/Target"
            },
            {
              "type": "null"
            }
          ]
        },
        "applied": {
          "const": false,
          "type": "boolean"
        },
        "disposition": {
          "type": "string",
          "enum": [
            "noted",
            "next_version"
          ]
        },
        "replayed": {
          "type": "boolean"
        },
        "messageId": {
          "$ref": "#/$defs/Id"
        },
        "messageRevision": {
          "type": "integer",
          "minimum": 1
        },
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "contentSource": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "target",
        "workId",
        "contentSource",
        "applied",
        "disposition",
        "replayed",
        "messageId",
        "messageRevision"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "target": {
                "type": "null"
              }
            }
          },
          "then": {
            "properties": {
              "workId": {
                "not": {
                  "type": "null"
                }
              },
              "contentSource": {
                "not": {
                  "type": "null"
                }
              }
            },
            "required": [
              "workId",
              "contentSource"
            ]
          }
        }
      ]
    },
    "ModelBinding": {
      "type": "object",
      "properties": {
        "providerId": {
          "$ref": "#/$defs/Id"
        },
        "modelId": {
          "$ref": "#/$defs/ProviderModelId"
        },
        "connectionId": {
          "$ref": "#/$defs/Id"
        },
        "configurationRevisionId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "providerId",
        "modelId",
        "connectionId",
        "configurationRevisionId"
      ],
      "additionalProperties": false
    },
    "ModelEntry": {
      "type": "object",
      "properties": {
        "binding": {
          "$ref": "#/$defs/ModelBinding"
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "kind": {
          "type": "string",
          "enum": [
            "text",
            "image",
            "video",
            "speech",
            "music"
          ]
        },
        "features": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 300
          },
          "minItems": 0,
          "maxItems": 12
        },
        "availability": {
          "type": "string",
          "enum": [
            "configured",
            "unavailable",
            "unverified"
          ]
        },
        "verificationNote": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "isDefault": {
          "type": "boolean"
        },
        "connectionName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120,
          "description": "所属连接显示名（如火山方舟账号别名、Google Colab、免费服务），区分同名型号的不同账号，不含凭据。"
        },
        "costSummary": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200,
          "description": "面向确认界面的简短计费口径（如『¥1.51/秒 估价』『¥0.00 + Colab CU 估价』『¥0.00 免费配音』）。"
        },
        "externalUnit": {
          "type": "string",
          "enum": [
            "colab_cu",
            "flow_video_credits",
            "flow_music_credits"
          ]
        },
        "voices": {
          "type": "array",
          "minItems": 1,
          "maxItems": 32,
          "items": {
            "type": "object",
            "properties": {
              "id": {
                "type": "string",
                "minLength": 1,
                "maxLength": 200
              },
              "label": {
                "type": "string",
                "minLength": 1,
                "maxLength": 120
              }
            },
            "required": [
              "id",
              "label"
            ],
            "additionalProperties": false
          }
        },
        "defaultVoiceId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "capabilitySummary": {
          "type": "object",
          "properties": {
            "durationSecondsMin": {
              "type": "integer",
              "minimum": 1,
              "maximum": 120
            },
            "durationSecondsMax": {
              "type": "integer",
              "minimum": 1,
              "maximum": 120
            },
            "resolutions": {
              "type": "array",
              "minItems": 1,
              "maxItems": 24,
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 40
              }
            },
            "aspectRatios": {
              "type": "array",
              "minItems": 1,
              "maxItems": 8,
              "items": {
                "$ref": "#/$defs/ImageAspectRatio"
              }
            },
            "requiresFirstFrame": {
              "type": "boolean"
            },
            "supportsReferenceImages": {
              "type": "boolean"
            },
            "audioModes": {
              "type": "array",
              "minItems": 1,
              "maxItems": 2,
              "items": {
                "type": "string",
                "enum": [
                  "none",
                  "native"
                ]
              }
            },
            "formats": {
              "type": "array",
              "minItems": 1,
              "maxItems": 4,
              "items": {
                "type": "string",
                "enum": [
                  "wav",
                  "mp3"
                ]
              }
            }
          },
          "additionalProperties": false
        }
      },
      "required": [
        "binding",
        "name",
        "kind",
        "features",
        "availability",
        "verificationNote",
        "isDefault"
      ],
      "additionalProperties": false
    },
    "SkillSummary": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 80
        },
        "description": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        }
      },
      "required": [
        "id",
        "name",
        "description"
      ],
      "additionalProperties": false
    },
    "SkillPackage": {
      "type": "object",
      "description": "当前已配置来源的 Skill 发现结果；内置来源只读，诊断不含凭据或安装日志。id 是服务端从当前原生来源生成的稳定不透明标识；卸载时从当前列表映射来源。",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "source": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2048,
          "description": "Pi 原生 npm、Git 或服务端本机包目录来源；不含内嵌凭据。"
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "origin": {
          "type": "string",
          "enum": [
            "builtin",
            "installed"
          ]
        },
        "skillIds": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "minItems": 0,
          "maxItems": 200,
          "uniqueItems": true
        },
        "status": {
          "type": "string",
          "enum": [
            "ready",
            "no_skills",
            "invalid"
          ],
          "description": "ready 仅表示实际发现 Skill，不代表其创作依赖已就绪；执行可用性单独看 runtimeStatus。"
        },
        "diagnostics": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 1200
          },
          "minItems": 0,
          "maxItems": 200
        },
        "runtimeStatus": {
          "type": "string",
          "enum": [
            "unchecked",
            "ready",
            "unavailable"
          ],
          "description": "按 SKILL.md 的 metadata.frame.requires 声明核验创作沙箱。bins 列出命令，pythonModules 列出 Python 顶层模块。无依赖声明为 unchecked，全部实测可用为 ready，否则在 runtimeMissing 展示缺失项。"
        },
        "runtimeMissing": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 300
          },
          "minItems": 0,
          "maxItems": 32
        }
      },
      "required": [
        "id",
        "source",
        "name",
        "origin",
        "skillIds",
        "status",
        "diagnostics",
        "runtimeStatus",
        "runtimeMissing"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "runtimeStatus": {
                "type": "string",
                "const": "ready"
              }
            },
            "required": [
              "runtimeStatus"
            ]
          },
          "then": {
            "properties": {
              "runtimeMissing": {
                "type": "array",
                "maxItems": 0
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "runtimeStatus": {
                "type": "string",
                "const": "unavailable"
              }
            },
            "required": [
              "runtimeStatus"
            ]
          },
          "then": {
            "properties": {
              "runtimeMissing": {
                "type": "array",
                "minItems": 1
              }
            }
          }
        }
      ]
    },
    "SkillPackageMutation": {
      "type": "object",
      "description": "当前进程中的包管理操作；不构成持久命令回执或依赖命令执行证明。",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "install",
            "remove"
          ]
        },
        "source": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2048
        }
      },
      "required": [
        "action",
        "source"
      ],
      "additionalProperties": false
    },
    "SkillPackagesView": {
      "type": "object",
      "description": "应用当前已配置包、实际发现的 Skill 与解析诊断；只读刷新不会安装或升级包。skills 与 Bootstrap 使用同一当前目录。",
      "properties": {
        "packages": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/SkillPackage"
          },
          "minItems": 0,
          "maxItems": 200
        },
        "skills": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/SkillSummary"
          },
          "minItems": 0,
          "maxItems": 200
        },
        "mutation": {
          "anyOf": [
            {
              "$ref": "#/$defs/SkillPackageMutation"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "packages",
        "skills",
        "mutation"
      ],
      "additionalProperties": false
    },
    "InstallSkillPackage": {
      "type": "object",
      "properties": {
        "source": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2048,
          "description": "服务器本机包目录、npm 注册表包名或公共 HTTPS Git 仓库。安装前核验目录边界或远端主机，Git 禁用文件协议和重定向。SDK 负责解析包与 manifest。"
        }
      },
      "required": [
        "source"
      ],
      "additionalProperties": false
    },
    "RemoveSkillPackage": {
      "type": "object",
      "description": "packageId 是当前 SkillPackagesView 中已安装包的标识；不能提交任意文件路径，内置包不可卸载。",
      "properties": {
        "packageId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "packageId"
      ],
      "additionalProperties": false
    },
    "Bootstrap": {
      "type": "object",
      "properties": {
        "ownerId": {
          "$ref": "#/$defs/Id"
        },
        "displayName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 80
        },
        "models": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ModelEntry"
          },
          "minItems": 0,
          "maxItems": 200
        },
        "skills": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/SkillSummary"
          },
          "minItems": 0,
          "maxItems": 200
        },
        "accountRole": {
          "$ref": "#/$defs/StudioRole"
        }
      },
      "required": [
        "ownerId",
        "displayName",
        "models",
        "skills"
      ],
      "additionalProperties": false
    },
    "InputRef": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "text",
              "type": "string"
            },
            "text": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64000,
              "description": "本次制作使用的完整文字，随提案与执行快照冻结；不创建作品或模板。"
            }
          },
          "required": [
            "kind",
            "text"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "artifact_revision",
              "type": "string"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            },
            "digest": {
              "$ref": "#/$defs/Digest"
            }
          },
          "required": [
            "kind",
            "artifactId",
            "revisionId",
            "digest"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "blob",
              "type": "string"
            },
            "blobId": {
              "$ref": "#/$defs/Id"
            },
            "digest": {
              "$ref": "#/$defs/Digest"
            }
          },
          "required": [
            "kind",
            "blobId",
            "digest"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "operation_output",
              "type": "string"
            },
            "producerOperationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "producerOperationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "project_revision"
            },
            "projectRevision": {
              "$ref": "#/$defs/RevisionRef"
            },
            "digest": {
              "$ref": "#/$defs/Digest"
            }
          },
          "required": [
            "kind",
            "projectRevision",
            "digest"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ToolSearchMaterials": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "kind": {
          "type": "string",
          "enum": [
            "image",
            "video",
            "audio"
          ]
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 10
        },
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "provider": {
          "anyOf": [
            {
              "$ref": "#/$defs/MaterialProvider"
            },
            {
              "type": "null"
            }
          ],
          "description": "指定已启用来源；图片/视频省略按Pexels，音乐省略选首个已启用曲源。可按用户目标指定曲源。指定不支持的类型不会暗换来源。"
        }
      },
      "required": [
        "query",
        "kind",
        "limit"
      ],
      "additionalProperties": false,
      "description": "搜索已启用来源的image/video/audio素材并保存原批次顺序；跨轮用read_material_batch读原批次，import_material采用后才可交付blob。音频声乐标注来自供应商，未知不猜；音乐搜索不自动开始视频事项。"
    },
    "ToolReadTrends": {
      "type": "object",
      "properties": {
        "sourceIds": {
          "type": "array",
          "items": {
            "type": "string",
            "pattern": "^[A-Za-z0-9_-]{1,80}$"
          },
          "minItems": 1,
          "maxItems": 5,
          "uniqueItems": true
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 20
        },
        "musicChart": {
          "type": "string",
          "enum": [
            "douyin-music",
            "tiktok-sounds"
          ],
          "description": "选平台热歌榜时不带 NewsNow 的 sourceIds；查两个平台可分别调用。"
        }
      },
      "required": [
        "limit"
      ],
      "additionalProperties": false,
      "description": "读取已启用的平台热歌榜或已配置的 NewsNow 资讯。limit 为每个来源的条目上限。音乐榜只提供发现链接，不授予音频采用权。"
    },
    "ToolImportMaterial": {
      "type": "object",
      "properties": {
        "candidateId": {
          "$ref": "#/$defs/Id"
        },
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "usage": {
          "type": "string",
          "enum": [
            "personal_social_ugc",
            "other"
          ],
          "description": "FreeToUse免费采用须明确为个人社交平台自制内容personal_social_ugc；商业/品牌/赞助等other不适用。用途不明先问一次；其他素材可省略。"
        }
      },
      "required": [
        "candidateId"
      ],
      "additionalProperties": false,
      "description": "采用本会话原批次的准确候选为私有媒体blob并登记来源；重复采用复用原文件与许可事实。不构成方案认可、制作授权或定稿。FreeToUse免费音乐须明确个人社交平台UGC用途。"
    },
    "TrendItem": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        },
        "url": {
          "type": "string",
          "minLength": 8,
          "maxLength": 2048
        },
        "publishedAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        },
        "rank": {
          "type": "integer",
          "minimum": 1
        },
        "artist": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        }
      },
      "required": [
        "id",
        "title",
        "url",
        "publishedAt",
        "rank"
      ],
      "additionalProperties": false
    },
    "TrendSnapshot": {
      "type": "object",
      "properties": {
        "sourceId": {
          "type": "string",
          "pattern": "^[A-Za-z0-9_-]{1,80}$"
        },
        "status": {
          "type": "string",
          "enum": [
            "success",
            "cache",
            "unavailable"
          ]
        },
        "sourceUpdatedAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        },
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/TrendItem"
          },
          "minItems": 0,
          "maxItems": 20
        },
        "error": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 300
            },
            {
              "type": "null"
            }
          ]
        },
        "chartUrl": {
          "type": "string",
          "format": "uri"
        },
        "linkKind": {
          "type": "string",
          "enum": [
            "platform_search",
            "platform_sound"
          ],
          "description": "曲名搜索页或具体原声页。"
        }
      },
      "required": [
        "sourceId",
        "status",
        "sourceUpdatedAt",
        "items",
        "error"
      ],
      "additionalProperties": false
    },
    "TrendReadResult": {
      "type": "object",
      "properties": {
        "sources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/TrendSnapshot"
          },
          "minItems": 1,
          "maxItems": 5
        },
        "retrievedAt": {
          "$ref": "#/$defs/Time"
        },
        "topics": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 80
          },
          "minItems": 0,
          "maxItems": 10
        }
      },
      "required": [
        "sources",
        "retrievedAt",
        "topics"
      ],
      "additionalProperties": false
    },
    "VideoParameters": {
      "type": "object",
      "properties": {
        "durationSeconds": {
          "type": "integer",
          "minimum": 1,
          "maximum": 600
        },
        "aspectRatio": {
          "type": "string",
          "enum": [
            "16:9",
            "9:16",
            "1:1"
          ]
        },
        "resolution": {
          "type": "string",
          "minLength": 1,
          "maxLength": 40
        },
        "audioMode": {
          "type": "string",
          "enum": [
            "none",
            "native"
          ]
        },
        "firstFrameSlot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 30
        },
        "lastFrameSlot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 30
        },
        "referenceImageSlots": {
          "type": "array",
          "items": {
            "type": "integer",
            "minimum": 0,
            "maximum": 30
          },
          "minItems": 1,
          "maxItems": 30,
          "uniqueItems": true
        },
        "outputCount": {
          "type": "integer",
          "minimum": 1,
          "maximum": 8,
          "description": "单次操作官方页面产出数量（优先 1；官方页固定一次返回多份时记录真实数量，单次提交并选取其中一份成品）。"
        },
        "hdMaxCredits": {
          "type": "integer",
          "minimum": 0,
          "maximum": 5,
          "description": "可选：已授权用于 Flow 官方 1080p 升频下载的额外积分预算上限（按已知型号与冻结时长核定，当前已核实每镜至多 5：如 Omni 1.2 Flash 15 秒<=5、8 秒=0）；缺省表示不授权额外高清扣点，老冻结单不隐式新增授权。"
        },
        "sourceVideoSlot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 0
        },
        "videoMode": {
          "type": "string",
          "enum": [
            "edit",
            "extend"
          ]
        }
      },
      "required": [
        "durationSeconds",
        "aspectRatio",
        "resolution",
        "audioMode"
      ],
      "dependentRequired": {
        "sourceVideoSlot": [
          "videoMode"
        ],
        "videoMode": [
          "sourceVideoSlot"
        ]
      },
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "required": [
              "referenceImageSlots"
            ],
            "properties": {
              "referenceImageSlots": {}
            }
          },
          "then": {
            "not": {
              "anyOf": [
                {
                  "required": [
                    "firstFrameSlot"
                  ],
                  "properties": {
                    "firstFrameSlot": {}
                  }
                },
                {
                  "required": [
                    "lastFrameSlot"
                  ],
                  "properties": {
                    "lastFrameSlot": {}
                  }
                }
              ]
            }
          }
        },
        {
          "if": {
            "required": [
              "sourceVideoSlot"
            ],
            "properties": {
              "sourceVideoSlot": {}
            }
          },
          "then": {
            "not": {
              "anyOf": [
                {
                  "required": [
                    "firstFrameSlot"
                  ],
                  "properties": {
                    "firstFrameSlot": {}
                  }
                },
                {
                  "required": [
                    "lastFrameSlot"
                  ],
                  "properties": {
                    "lastFrameSlot": {}
                  }
                },
                {
                  "required": [
                    "referenceImageSlots"
                  ],
                  "properties": {
                    "referenceImageSlots": {}
                  }
                }
              ]
            }
          }
        }
      ]
    },
    "ImageParameters": {
      "type": "object",
      "properties": {
        "aspectRatio": {
          "$ref": "#/$defs/ImageAspectRatio"
        },
        "resolution": {
          "type": "string",
          "minLength": 1,
          "maxLength": 40
        }
      },
      "required": [
        "aspectRatio",
        "resolution"
      ],
      "additionalProperties": false
    },
    "SpeechParameters": {
      "type": "object",
      "properties": {
        "voiceId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200,
          "description": "供应商声线标识，原样传递不做改写；可含空格与括号（如 MiniMax 系统声线 Chinese (Mandarin)_News_Anchor），不套内部 Id 正则。具体可执行声线集合由当前 speech profile 判定。"
        },
        "format": {
          "type": "string",
          "enum": [
            "mp3",
            "wav"
          ]
        },
        "rate": {
          "type": "string",
          "pattern": "^[+-]\\d{1,3}%$",
          "description": "可选生成语速（仅支持可调语速的配音通道如 edge-tts 使用，缺省 +0%）。"
        }
      },
      "required": [
        "voiceId",
        "format"
      ],
      "additionalProperties": false
    },
    "RenderParameters": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "format": {
              "const": "mp4",
              "type": "string"
            },
            "width": {
              "$ref": "#/$defs/RenderDimension"
            },
            "height": {
              "$ref": "#/$defs/RenderDimension"
            },
            "fps": {
              "$ref": "#/$defs/RenderFrameRate"
            },
            "assembly": {
              "const": "ordered_concat",
              "type": "string"
            },
            "audioMode": {
              "$ref": "#/$defs/OrderedConcatAudioMode"
            },
            "segmentIds": {
              "$ref": "#/$defs/OrderedConcatSegmentIds"
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "visualStyles": {
              "$ref": "#/$defs/OrderedConcatVisualStyles"
            }
          },
          "required": [
            "format",
            "width",
            "height",
            "fps",
            "assembly"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "format": {
              "const": "mp4",
              "type": "string"
            },
            "width": {
              "$ref": "#/$defs/RenderDimension"
            },
            "height": {
              "$ref": "#/$defs/RenderDimension"
            },
            "fps": {
              "$ref": "#/$defs/RenderFrameRate"
            },
            "assembly": {
              "const": "narrated_concat",
              "type": "string"
            },
            "videoInputSlots": {
              "$ref": "#/$defs/NarratedConcatVideoInputSlots"
            },
            "narrationInputSlot": {
              "$ref": "#/$defs/NarratedConcatNarrationInputSlot"
            },
            "durationPolicy": {
              "const": "preserve_all",
              "type": "string"
            },
            "segmentIds": {
              "$ref": "#/$defs/NarratedConcatSegmentIds"
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "visualStyles": {
              "$ref": "#/$defs/OrderedConcatVisualStyles"
            }
          },
          "required": [
            "format",
            "width",
            "height",
            "fps",
            "assembly",
            "videoInputSlots",
            "narrationInputSlot",
            "durationPolicy"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "format": {
              "const": "mp4",
              "type": "string"
            },
            "width": {
              "$ref": "#/$defs/RenderDimension"
            },
            "height": {
              "$ref": "#/$defs/RenderDimension"
            },
            "fps": {
              "$ref": "#/$defs/RenderFrameRate"
            },
            "assembly": {
              "const": "timed_narrated_concat",
              "type": "string"
            },
            "segments": {
              "$ref": "#/$defs/TimedNarratedConcatSegments"
            },
            "narrationInputSlot": {
              "$ref": "#/$defs/NarratedConcatNarrationInputSlot"
            },
            "segmentIds": {
              "$ref": "#/$defs/TimedNarratedConcatSegmentIds"
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "subtitles": {
              "$ref": "#/$defs/RenderSubtitles"
            }
          },
          "required": [
            "format",
            "width",
            "height",
            "fps",
            "assembly",
            "segments",
            "narrationInputSlot"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "format": {
              "type": "string",
              "const": "mp4"
            },
            "width": {
              "$ref": "#/$defs/RenderDimension"
            },
            "height": {
              "$ref": "#/$defs/RenderDimension"
            },
            "fps": {
              "$ref": "#/$defs/RenderFrameRate"
            },
            "assembly": {
              "type": "string",
              "const": "mixed_concat"
            },
            "segments": {
              "$ref": "#/$defs/MixedConcatSegments"
            },
            "segmentIds": {
              "$ref": "#/$defs/MixedConcatSegmentIds"
            },
            "music": {
              "$ref": "#/$defs/MixedConcatMusic"
            },
            "narration": {
              "$ref": "#/$defs/MixedConcatNarration"
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "subtitles": {
              "$ref": "#/$defs/RenderSubtitles"
            },
            "audioMix": {
              "$ref": "#/$defs/MixedConcatAudioMix"
            },
            "dataCards": {
              "$ref": "#/$defs/MixedConcatDataCards"
            },
            "visualPatches": {
              "$ref": "#/$defs/MixedConcatVisualPatches"
            },
            "audioProtection": {
              "$ref": "#/$defs/MixedConcatAudioProtection"
            },
            "lipSync": {
              "$ref": "#/$defs/LegacyMixedConcatLipSync"
            }
          },
          "required": [
            "format",
            "width",
            "height",
            "fps",
            "assembly",
            "segments",
            "segmentIds"
          ],
          "additionalProperties": false,
          "description": "三路声音按冻结参数混音：视觉时长≤1800s、所有输入合计≤36；原声逐段0–1，音乐最多一路且绑定本会话已采用候选，配音完整使用。prepare核对槽位/范围/fade/来源并展开缺省原声增益；没有有声独立配音时duck冻结false。48kHz立体声AAC（或无损ALAC），不延长画面或截配音。"
        },
        {
          "$ref": "#/$defs/CodeProjectParameters"
        },
        {
          "$ref": "#/$defs/AudioPodcastParameters"
        }
      ]
    },
    "OperationSpec": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 31
            },
            "maxCreateAttempts": {
              "type": "integer",
              "minimum": 1,
              "maximum": 3
            },
            "quotePerAttempt": {
              "$ref": "#/$defs/Money"
            },
            "priceKind": {
              "type": "string",
              "enum": [
                "bounded",
                "estimate"
              ]
            },
            "kind": {
              "const": "video",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "parameters": {
              "$ref": "#/$defs/VideoParameters"
            },
            "externalQuote": {
              "$ref": "#/$defs/ExternalMembershipQuote"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "quotePerAttempt",
            "priceKind",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "maxCreateAttempts": {
              "type": "integer",
              "minimum": 1,
              "maximum": 3
            },
            "quotePerAttempt": {
              "$ref": "#/$defs/Money"
            },
            "priceKind": {
              "type": "string",
              "enum": [
                "bounded",
                "estimate"
              ]
            },
            "kind": {
              "const": "image",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "parameters": {
              "$ref": "#/$defs/ImageParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "quotePerAttempt",
            "priceKind",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "maxCreateAttempts": {
              "type": "integer",
              "minimum": 1,
              "maximum": 3
            },
            "quotePerAttempt": {
              "$ref": "#/$defs/Money"
            },
            "priceKind": {
              "type": "string",
              "enum": [
                "bounded",
                "estimate"
              ]
            },
            "kind": {
              "const": "speech",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "parameters": {
              "$ref": "#/$defs/SpeechParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "quotePerAttempt",
            "priceKind",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 0,
              "maxItems": 48
            },
            "maxCreateAttempts": {
              "type": "integer",
              "const": 1
            },
            "quotePerAttempt": {
              "allOf": [
                {
                  "$ref": "#/$defs/Money"
                },
                {
                  "type": "object",
                  "properties": {
                    "amountMinor": {
                      "const": 0
                    }
                  },
                  "required": [
                    "amountMinor"
                  ]
                }
              ]
            },
            "priceKind": {
              "type": "string",
              "const": "bounded"
            },
            "kind": {
              "const": "render",
              "type": "string"
            },
            "model": {
              "type": "null"
            },
            "parameters": {
              "$ref": "#/$defs/RenderParameters"
            },
            "musicSource": {
              "$ref": "#/$defs/MediaProvenance",
              "description": "只读：prepare按music.candidateId与音频blob准确绑定首次采用事实，在digest前冻结；工具及OperationRequest不接受提交。"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "quotePerAttempt",
            "priceKind",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "maxCreateAttempts": {
              "type": "integer",
              "minimum": 1,
              "maximum": 3
            },
            "quotePerAttempt": {
              "$ref": "#/$defs/Money"
            },
            "priceKind": {
              "type": "string",
              "enum": [
                "bounded",
                "estimate"
              ]
            },
            "kind": {
              "const": "music",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "parameters": {
              "$ref": "#/$defs/MusicParameters"
            },
            "externalQuote": {
              "$ref": "#/$defs/ExternalMembershipQuote"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "quotePerAttempt",
            "priceKind",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ProductionSpec": {
      "type": "object",
      "properties": {
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/OperationSpec"
          },
          "minItems": 1,
          "maxItems": 48
        },
        "finalOutput": {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "operationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        "maxSpend": {
          "$ref": "#/$defs/Money"
        },
        "inputSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ContentSource"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "reviewInputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "outputTarget": {
          "anyOf": [
            {
              "$ref": "#/$defs/ReviewTarget"
            },
            {
              "type": "null"
            }
          ]
        },
        "purpose": {
          "$ref": "#/$defs/CreationPurpose"
        },
        "scope": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "type": {
          "type": "string",
          "const": "paid_production"
        },
        "requestSource": {
          "$ref": "#/$defs/RequestSource"
        },
        "defaultsAtPrepare": {
          "$ref": "#/$defs/ProposalDefaultsSnapshot"
        },
        "modelLabels": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ProposalModelLabel"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "selectionSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/OperationSelectionSource"
          },
          "minItems": 0,
          "maxItems": 48
        },
        "afterRun": {
          "type": "string",
          "enum": [
            "auto_edit_draft",
            "deliver_raw_only"
          ],
          "description": "提案执行完毕后的结构化后处理意图：auto_edit_draft 表示完成后自动接续本地混剪/字幕与交付前 QC；deliver_raw_only 或缺省表示仅交付原片/配音候选并停等。"
        }
      },
      "required": [
        "workId",
        "title",
        "operations",
        "finalOutput",
        "maxSpend",
        "inputSources",
        "reviewInputs",
        "purpose",
        "scope",
        "type",
        "requestSource"
      ],
      "additionalProperties": false
    },
    "PrepareProposal": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "spec": {
          "$ref": "#/$defs/ProductionIntent"
        },
        "replacesProposal": {
          "$ref": "#/$defs/ProposalRef",
          "description": "仅在用户明确替换某份报价时提供其准确 ID 和 digest。服务端核对同一会话、事项、方案与制作范围后撤销指定旧 ready 报价；普通备选和其他事项不受影响。新额度不足时旧报价仍已撤销，新提案不可执行。此意图不进入媒体执行 spec。"
        }
      },
      "required": [
        "commandId",
        "spec"
      ],
      "additionalProperties": false
    },
    "ProposalAutoEditState": {
      "type": "string",
      "enum": [
        "planned",
        "waiting",
        "processing",
        "submitted",
        "completed",
        "failed",
        "stopped"
      ],
      "description": "明确委托完整成片后的结构化自动剪合接续状态；无委托的普通提案省略此字段。"
    },
    "ProposalAutoEditReason": {
      "type": "string",
      "enum": [
        "user_stopped",
        "instruction_changed",
        "proposal_expired"
      ],
      "description": "自动剪合停止（stopped）的结构化原因；进行中、已提交、已结束、失败或无委托的提案省略此字段。"
    },
    "Proposal": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "conversationId": {
          "$ref": "#/$defs/Id"
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        },
        "spec": {
          "$ref": "#/$defs/PaidProductionSnapshot"
        },
        "state": {
          "type": "string",
          "enum": [
            "ready",
            "stale",
            "expired",
            "accepted"
          ]
        },
        "priceDisclosure": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1500
        },
        "expiresAt": {
          "$ref": "#/$defs/Time"
        },
        "acceptedRunId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "audioSummary": {
          "$ref": "#/$defs/AudioSummary"
        },
        "autoEdit": {
          "$ref": "#/$defs/ProposalAutoEditState"
        },
        "autoEditReason": {
          "$ref": "#/$defs/ProposalAutoEditReason"
        },
        "acceptanceBlocker": {
          "anyOf": [
            {
              "$ref": "#/$defs/AcceptanceBlocker"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "id",
        "conversationId",
        "digest",
        "spec",
        "state",
        "priceDisclosure",
        "expiresAt",
        "acceptedRunId",
        "revision",
        "acceptanceBlocker"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "state": {
                "const": "accepted"
              }
            }
          },
          "then": {
            "properties": {
              "acceptedRunId": {
                "$ref": "#/$defs/Id"
              }
            }
          },
          "else": {
            "properties": {
              "acceptedRunId": {
                "type": "null"
              }
            }
          }
        }
      ]
    },
    "AcceptProposal": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "proposalDigest": {
          "$ref": "#/$defs/Digest"
        }
      },
      "required": [
        "commandId",
        "proposalDigest"
      ],
      "additionalProperties": false
    },
    "ProposalDefaultsSnapshot": {
      "type": "object",
      "description": "准备提案快照时各涉及媒体类别的原默认绑定（null 表示准备当时该类未设默认）；历史提案省略时不回填。",
      "properties": {
        "image": {
          "anyOf": [
            {
              "$ref": "#/$defs/ModelBinding"
            },
            {
              "type": "null"
            }
          ]
        },
        "video": {
          "anyOf": [
            {
              "$ref": "#/$defs/ModelBinding"
            },
            {
              "type": "null"
            }
          ]
        },
        "speech": {
          "anyOf": [
            {
              "$ref": "#/$defs/ModelBinding"
            },
            {
              "type": "null"
            }
          ]
        },
        "music": {
          "anyOf": [
            {
              "$ref": "#/$defs/ModelBinding"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "additionalProperties": false
    },
    "ProposalModelLabel": {
      "type": "object",
      "description": "提案涉及的 configurationRevisionId 对应的脱敏可读展示快照。",
      "properties": {
        "configurationRevisionId": {
          "$ref": "#/$defs/Id"
        },
        "connectionName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "modelName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "costSummary": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "externalUnit": {
          "type": "string",
          "enum": [
            "colab_cu",
            "flow_video_credits",
            "flow_music_credits"
          ]
        },
        "defaultVoiceId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        }
      },
      "required": [
        "configurationRevisionId",
        "connectionName",
        "modelName"
      ],
      "additionalProperties": false
    },
    "OperationSelectionSource": {
      "type": "object",
      "properties": {
        "operationId": {
          "$ref": "#/$defs/Id"
        },
        "source": {
          "type": "string",
          "enum": [
            "default",
            "user_named",
            "card_selected",
            "pending_selection"
          ]
        }
      },
      "required": [
        "operationId",
        "source"
      ],
      "additionalProperties": false
    },
    "RebindOperationChange": {
      "type": "object",
      "properties": {
        "operationId": {
          "$ref": "#/$defs/Id"
        },
        "model": {
          "$ref": "#/$defs/ModelBinding"
        },
        "voiceId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        }
      },
      "required": [
        "operationId",
        "model"
      ],
      "additionalProperties": false
    },
    "RebindProposal": {
      "type": "object",
      "description": "提案内确定性换绑与重报价命令：按准确原摘要锁定作品、输入与目标，仅变更指定媒体操作的模型绑定与可选音色。",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedDigest": {
          "$ref": "#/$defs/Digest"
        },
        "changes": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RebindOperationChange"
          },
          "minItems": 1,
          "maxItems": 48
        }
      },
      "required": [
        "commandId",
        "expectedDigest",
        "changes"
      ],
      "additionalProperties": false
    },
    "RunState": {
      "type": "string",
      "enum": [
        "queued",
        "running",
        "unknown",
        "cancel_requested",
        "succeeded",
        "failed",
        "cancelled"
      ],
      "description": "Run 表示本次编排（后续步骤与本地执行/等待）；Attempt 表示一次供应商或本地尝试，终态独立判定。cancelled 表示本次后续执行停止：本地执行/等待结束、已有收据处理完毕且剩余 unknown 无可用查询渠道时收敛；不保证远端尝试已取消，已提交 Attempt 保持 unknown、未知费用份额保留。"
    },
    "RunOperation": {
      "type": "object",
      "properties": {
        "operationId": {
          "$ref": "#/$defs/Id"
        },
        "kind": {
          "type": "string",
          "enum": [
            "video",
            "image",
            "speech",
            "render",
            "music"
          ]
        },
        "state": {
          "type": "string",
          "enum": [
            "pending",
            "running",
            "succeeded",
            "failed",
            "cancelled"
          ]
        },
        "media": {
          "anyOf": [
            {
              "$ref": "#/$defs/MediaContent"
            },
            {
              "type": "null"
            }
          ]
        },
        "usage": {
          "$ref": "#/$defs/ProviderUsage",
          "description": "有实测记录时附上供应商用量；缺失不是零。"
        }
      },
      "required": [
        "operationId",
        "kind",
        "state",
        "media"
      ],
      "additionalProperties": false,
      "description": "冻结规格里一个操作步骤的只读执行事实；media 仅在输出落盘后给出，media 为 null 不代表失败。"
    },
    "Finance": {
      "type": "object",
      "properties": {
        "state": {
          "type": "string",
          "enum": [
            "reserved",
            "pending_reconciliation",
            "settled"
          ]
        },
        "currency": {
          "const": "CNY",
          "type": "string"
        },
        "reservedMinor": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "pendingUnknownMinor": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "settledMinor": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "priceKind": {
          "type": "string",
          "enum": [
            "bounded",
            "estimate"
          ]
        }
      },
      "required": [
        "state",
        "currency",
        "reservedMinor",
        "pendingUnknownMinor",
        "settledMinor",
        "priceKind"
      ],
      "additionalProperties": false,
      "description": "三类金额互斥记账；未知从 reserved 转移，不能重复求和。实际超过预算仍完整记录。",
      "allOf": [
        {
          "if": {
            "properties": {
              "state": {
                "const": "settled"
              }
            }
          },
          "then": {
            "properties": {
              "reservedMinor": {
                "const": 0
              },
              "pendingUnknownMinor": {
                "const": 0
              }
            }
          }
        }
      ]
    },
    "RunSegment": {
      "type": "object",
      "properties": {
        "segmentId": {
          "$ref": "#/$defs/Id",
          "description": "对应本 run 冻结方案 section 的 id。"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "plan": {
          "$ref": "#/$defs/RevisionRef",
          "description": "本 run 冻结采用的方案修订。"
        },
        "content": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ],
          "description": "该段准确采用的内容来源；无对应内容段落的补画面段为 null。"
        },
        "sourceSectionIds": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "minItems": 0,
          "maxItems": 24,
          "description": "方案段落记录的内容段落引用，照冻结方案抄录。"
        },
        "media": {
          "anyOf": [
            {
              "$ref": "#/$defs/MediaContent"
            },
            {
              "type": "null"
            }
          ],
          "description": "该段画面输出；未就绪为 null。复用段仍为原 blob 与来源。"
        },
        "revision": {
          "anyOf": [
            {
              "$ref": "#/$defs/RevisionRef"
            },
            {
              "type": "null"
            }
          ],
          "description": "仅当冻结输入直接是 artifact_revision 时给出；operation_output 或只有 blob 事实时为 null，不反查任选一份修订。"
        },
        "state": {
          "type": "string",
          "enum": [
            "pending",
            "running",
            "succeeded",
            "failed",
            "cancelled"
          ],
          "description": "该段对应生产操作的真实执行状态。"
        },
        "startMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 86400000
            },
            {
              "type": "null"
            }
          ],
          "description": "仅 timed 段给出：该段在源输入上的实际起始偏移；无裁切为 null。"
        },
        "durationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 1800000
            },
            {
              "type": "null"
            }
          ],
          "description": "仅 timed 段给出实际定长；无定长为 null。"
        }
      },
      "required": [
        "segmentId",
        "title",
        "plan",
        "content",
        "sourceSectionIds",
        "media",
        "revision",
        "state",
        "startMs",
        "durationMs"
      ],
      "additionalProperties": false,
      "description": "Run.segments 的只读投影：实际片段→冻结 render 输入槽→operation_output 或既有 blob→准确 plan section→内容 section。范围以 finalOutput render 的视觉输入为准；输入是另一项 render 结果时作为一个整体片段，不递归。"
    },
    "Run": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "conversationId": {
          "$ref": "#/$defs/Id"
        },
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "snapshotId": {
          "$ref": "#/$defs/Id"
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "state": {
          "$ref": "#/$defs/RunState"
        },
        "finance": {
          "anyOf": [
            {
              "$ref": "#/$defs/Finance"
            },
            {
              "type": "null"
            }
          ]
        },
        "inputRevisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "outputRevisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 96
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RunOperation"
          },
          "minItems": 0,
          "maxItems": 48,
          "description": "按冻结规格顺序排列的操作步骤及其真实状态；与 HTTP、SSE 投影和 read_run 共用同一事实。"
        },
        "colabTiming": {
          "type": "object",
          "description": "从受理到 Frame 可播放（媒体校验并发布）；不包含客户端网络和解码等待。无发布证据的阶段省略。",
          "properties": {
            "firstPlayableMs": {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            "allShotsPlayableMs": {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            "finalOutputPlayableMs": {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            }
          },
          "required": [
            "firstPlayableMs"
          ],
          "additionalProperties": false
        },
        "segments": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RunSegment"
          },
          "minItems": 0,
          "maxItems": 36,
          "description": "按 finalOutput render 视觉顺序排列的片段事实；render 未带 segmentIds 或无方案来源时为空数组。单项原生视频照常呈现整片。"
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        },
        "issue": {
          "anyOf": [
            {
              "type": "object",
              "properties": {
                "code": {
                  "type": "string",
                  "enum": [
                    "PROVIDER_UNKNOWN",
                    "PROVIDER_FAILED",
                    "CANCEL_UNSUPPORTED",
                    "BUDGET_EXHAUSTED",
                    "INPUT_UNAVAILABLE"
                  ]
                },
                "message": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 9600,
                  "description": "有界诊断；本地执行可保留约 8KiB 真实输出尾部及退出上下文，沿 read_run 返回。"
                }
              },
              "required": [
                "code",
                "message"
              ],
              "additionalProperties": false
            },
            {
              "type": "null"
            }
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "audioSummary": {
          "$ref": "#/$defs/AudioSummary"
        },
        "origin": {
          "$ref": "#/$defs/RunOrigin"
        },
        "remixOf": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "id",
        "conversationId",
        "workId",
        "snapshotId",
        "revision",
        "state",
        "finance",
        "inputRevisions",
        "outputRevisions",
        "operations",
        "segments",
        "createdAt",
        "updatedAt",
        "issue",
        "title",
        "origin"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "origin": {
                "type": "object",
                "properties": {
                  "kind": {
                    "type": "string",
                    "const": "local_request"
                  }
                },
                "required": [
                  "kind"
                ]
              }
            },
            "required": [
              "origin"
            ]
          },
          "then": {
            "properties": {
              "finance": {
                "type": "null"
              }
            }
          },
          "else": {
            "properties": {
              "finance": {
                "$ref": "#/$defs/Finance"
              }
            }
          }
        }
      ]
    },
    "AdmissionReceipt": {
      "type": "object",
      "properties": {
        "receiptId": {
          "$ref": "#/$defs/Id"
        },
        "replayed": {
          "type": "boolean"
        },
        "run": {
          "$ref": "#/$defs/Run"
        }
      },
      "required": [
        "receiptId",
        "replayed",
        "run"
      ],
      "additionalProperties": false
    },
    "CancelRun": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "commandId",
        "expectedRevision"
      ],
      "additionalProperties": false
    },
    "CancelReceipt": {
      "type": "object",
      "properties": {
        "receiptId": {
          "$ref": "#/$defs/Id"
        },
        "replayed": {
          "type": "boolean"
        },
        "run": {
          "$ref": "#/$defs/Run"
        },
        "cancellation": {
          "type": "string",
          "enum": [
            "requested",
            "already_terminal"
          ]
        }
      },
      "required": [
        "receiptId",
        "replayed",
        "run",
        "cancellation"
      ],
      "additionalProperties": false
    },
    "ConversationPage": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Conversation"
          },
          "minItems": 0,
          "maxItems": 50
        },
        "nextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        },
        "watermark": {
          "$ref": "#/$defs/Cursor"
        }
      },
      "required": [
        "items",
        "nextCursor",
        "watermark"
      ],
      "additionalProperties": false
    },
    "MessagePage": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Message"
          },
          "minItems": 0,
          "maxItems": 50
        },
        "nextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        },
        "watermark": {
          "$ref": "#/$defs/Cursor"
        }
      },
      "required": [
        "items",
        "nextCursor",
        "watermark"
      ],
      "additionalProperties": false
    },
    "ArtifactPage": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ArtifactHead"
          },
          "minItems": 0,
          "maxItems": 50
        },
        "nextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        },
        "watermark": {
          "$ref": "#/$defs/Cursor"
        }
      },
      "required": [
        "items",
        "nextCursor",
        "watermark"
      ],
      "additionalProperties": false
    },
    "RunPage": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Run"
          },
          "minItems": 0,
          "maxItems": 50
        },
        "nextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        },
        "watermark": {
          "$ref": "#/$defs/Cursor"
        }
      },
      "required": [
        "items",
        "nextCursor",
        "watermark"
      ],
      "additionalProperties": false
    },
    "WorkPage": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Work"
          },
          "minItems": 0,
          "maxItems": 50
        },
        "nextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        },
        "watermark": {
          "$ref": "#/$defs/Cursor"
        }
      },
      "required": [
        "items",
        "nextCursor",
        "watermark"
      ],
      "additionalProperties": false
    },
    "Snapshot": {
      "type": "object",
      "properties": {
        "conversation": {
          "$ref": "#/$defs/Conversation"
        },
        "eventCursor": {
          "$ref": "#/$defs/Cursor"
        },
        "messages": {
          "$ref": "#/$defs/MessagePage"
        },
        "artifacts": {
          "$ref": "#/$defs/ArtifactPage"
        },
        "runs": {
          "$ref": "#/$defs/RunPage"
        },
        "activeRequestId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "proposals": {
          "$ref": "#/$defs/ProposalPage"
        },
        "works": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Work"
          },
          "maxItems": 50
        },
        "worksNextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        },
        "materialBatches": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/MaterialBatchIndexItem"
          },
          "maxItems": 100
        }
      },
      "required": [
        "conversation",
        "eventCursor",
        "messages",
        "artifacts",
        "runs",
        "activeRequestId",
        "proposals",
        "works",
        "worksNextCursor",
        "materialBatches"
      ],
      "additionalProperties": false
    },
    "BusinessEvent": {
      "description": "作品库选材副本和免费配音产出也发送 artifact.delivered。裁剪通知不影响修订的认可资格。",
      "type": "object",
      "properties": {
        "eventId": {
          "$ref": "#/$defs/Id"
        },
        "cursor": {
          "$ref": "#/$defs/Cursor"
        },
        "conversationId": {
          "$ref": "#/$defs/Id"
        },
        "kind": {
          "type": "string",
          "enum": [
            "message.changed",
            "artifact.delivered",
            "proposal.changed",
            "run.changed",
            "conversation.changed",
            "work.changed",
            "material.changed"
          ]
        },
        "entityId": {
          "$ref": "#/$defs/Id"
        },
        "entityVersion": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "notification": {
          "type": "string",
          "enum": [
            "quiet",
            "new_output"
          ]
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        }
      },
      "required": [
        "eventId",
        "cursor",
        "conversationId",
        "kind",
        "entityId",
        "entityVersion",
        "notification",
        "createdAt"
      ],
      "additionalProperties": false
    },
    "TextDelta": {
      "type": "object",
      "properties": {
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "messageId": {
          "$ref": "#/$defs/Id"
        },
        "sequence": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "text": {
          "type": "string",
          "maxLength": 16000
        },
        "replace": {
          "type": "boolean",
          "description": "本回合新的助手答复开始；替换上一段暂态答复，避免把工具前后的文字拼成一份最终正文。"
        },
        "continuation": {
          "type": "boolean",
          "description": "慢连接回放时同一逻辑增量的后续小片：与首片同序号，客户端仅在序号等于当前尾帧时追加。"
        }
      },
      "required": [
        "requestId",
        "messageId",
        "sequence",
        "text"
      ],
      "additionalProperties": false
    },
    "ArtifactDraft": {
      "type": "object",
      "properties": {
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "messageId": {
          "$ref": "#/$defs/Id"
        },
        "draftId": {
          "$ref": "#/$defs/Id"
        },
        "sequence": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "state": {
          "type": "string",
          "enum": [
            "streaming",
            "cleared"
          ]
        },
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ArtifactDraftItem"
          },
          "minItems": 0,
          "maxItems": 8
        }
      },
      "required": [
        "requestId",
        "messageId",
        "draftId",
        "sequence",
        "state",
        "items"
      ],
      "additionalProperties": false,
      "description": "暂态内容草稿快照：draftId 是流关联键，不是 artifactId/revisionId；cleared 只结束预览，不证明成功或失败。",
      "allOf": [
        {
          "if": {
            "properties": {
              "state": {
                "const": "cleared"
              }
            }
          },
          "then": {
            "properties": {
              "items": {
                "type": "array",
                "maxItems": 0
              }
            }
          }
        }
      ]
    },
    "ArtifactDraftItem": {
      "type": "object",
      "properties": {
        "itemIndex": {
          "type": "integer",
          "minimum": 0,
          "maximum": 7
        },
        "title": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 120
            },
            {
              "type": "null"
            }
          ]
        },
        "kind": {
          "anyOf": [
            {
              "type": "string",
              "enum": [
                "prompt",
                "script",
                "analysis"
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "text": {
          "type": "string",
          "maxLength": 64000
        }
      },
      "required": [
        "itemIndex",
        "title",
        "kind",
        "text"
      ],
      "additionalProperties": false,
      "description": "缺失字段用 null/空文本表示尚未出现；空文本不是正式空文档。"
    },
    "ResetRequired": {
      "type": "object",
      "properties": {
        "reason": {
          "const": "cursor_expired",
          "type": "string"
        }
      },
      "required": [
        "reason"
      ],
      "additionalProperties": false
    },
    "ContextStatus": {
      "type": "object",
      "properties": {
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "sequence": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "phase": {
          "type": "string",
          "enum": [
            "compacting",
            "compacted",
            "failed",
            "cancelled"
          ]
        },
        "reason": {
          "type": "string",
          "enum": [
            "threshold",
            "overflow"
          ]
        },
        "willRetry": {
          "anyOf": [
            {
              "type": "boolean"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "requestId",
        "sequence",
        "phase",
        "reason",
        "willRetry"
      ],
      "additionalProperties": false,
      "description": "仅转发自动（threshold/overflow）上下文整理的暂态提示；不展示摘要内容，不是业务事件。",
      "allOf": [
        {
          "if": {
            "properties": {
              "phase": {
                "const": "compacting"
              }
            }
          },
          "then": {
            "properties": {
              "willRetry": {
                "type": "null"
              }
            }
          },
          "else": {
            "properties": {
              "willRetry": {
                "type": "boolean"
              }
            }
          }
        }
      ]
    },
    "ImageSetItemSource": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "artifactId",
            "revisionId"
          ],
          "properties": {
            "kind": {
              "type": "string",
              "const": "artifact_revision"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            },
            "itemIndex": {
              "type": "integer",
              "minimum": 0,
              "maximum": 34
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "runId",
            "operationId",
            "outputSlot"
          ],
          "properties": {
            "kind": {
              "type": "string",
              "const": "run_output"
            },
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "outputIndex": {
              "type": "integer",
              "minimum": 0,
              "maximum": 34
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "blobId"
          ],
          "properties": {
            "kind": {
              "type": "string",
              "const": "blob"
            },
            "blobId": {
              "$ref": "#/$defs/Id"
            }
          }
        },
        {
          "$ref": "#/$defs/MediaReferenceContent"
        },
        {
          "$ref": "#/$defs/LocalOutputInput"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "artifactId",
            "revisionId"
          ],
          "properties": {
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            }
          }
        }
      ]
    },
    "ImageSetDeliveryItemInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "source"
      ],
      "properties": {
        "itemId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64,
          "pattern": "^[A-Za-z0-9_-]+$"
        },
        "source": {
          "$ref": "#/$defs/ImageSetItemSource"
        },
        "caption": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 300
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "ImageSetReplaceItemInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "index",
        "source"
      ],
      "properties": {
        "index": {
          "type": "integer",
          "minimum": 0,
          "maximum": 34
        },
        "itemId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64,
          "pattern": "^[A-Za-z0-9_-]+$"
        },
        "source": {
          "$ref": "#/$defs/ImageSetItemSource"
        },
        "caption": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 300
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "ImageSetCreateInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "format",
        "items"
      ],
      "properties": {
        "format": {
          "type": "string",
          "const": "image_set"
        },
        "aspectRatio": {
          "$ref": "#/$defs/ImageAspectRatio"
        },
        "items": {
          "type": "array",
          "minItems": 1,
          "maxItems": 35,
          "items": {
            "$ref": "#/$defs/ImageSetDeliveryItemInput"
          }
        }
      }
    },
    "ImageSetReviseInput": {
      "oneOf": [
        {
          "$ref": "#/$defs/ImageSetCreateInput"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "format",
            "replaceItems"
          ],
          "properties": {
            "format": {
              "type": "string",
              "const": "image_set"
            },
            "aspectRatio": {
              "$ref": "#/$defs/ImageAspectRatio"
            },
            "replaceItems": {
              "type": "array",
              "minItems": 1,
              "maxItems": 35,
              "items": {
                "$ref": "#/$defs/ImageSetReplaceItemInput"
              }
            }
          }
        }
      ]
    },
    "DeliveryItem": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "mode": {
              "const": "create",
              "type": "string"
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "kind": {
              "type": "string",
              "enum": [
                "prompt",
                "script",
                "analysis"
              ]
            },
            "content": {
              "$ref": "#/$defs/MarkdownContent"
            }
          },
          "required": [
            "mode",
            "title",
            "kind",
            "content"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "mode": {
              "const": "create",
              "type": "string"
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "kind": {
              "type": "string",
              "enum": [
                "image",
                "video",
                "audio"
              ]
            },
            "content": {
              "oneOf": [
                {
                  "$ref": "#/$defs/MediaReferenceContent"
                },
                {
                  "$ref": "#/$defs/LocalOutputInput"
                }
              ]
            }
          },
          "required": [
            "mode",
            "title",
            "kind",
            "content"
          ],
          "additionalProperties": false,
          "description": "已采用素材可跨请求按同会话blob交付为媒体草稿；服务端核对类型和采用事实，不自动定稿。"
        },
        {
          "type": "object",
          "properties": {
            "mode": {
              "const": "create",
              "type": "string"
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "kind": {
              "const": "image",
              "type": "string"
            },
            "content": {
              "$ref": "#/$defs/ImageSetCreateInput"
            }
          },
          "required": [
            "mode",
            "title",
            "kind",
            "content"
          ],
          "additionalProperties": false,
          "description": "将 1..35 张本会话已落盘图片修订、执行输出或上传图片组装为有序套图（image_set）草稿。"
        },
        {
          "type": "object",
          "properties": {
            "mode": {
              "const": "revise",
              "type": "string"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "baseRevisionId": {
              "$ref": "#/$defs/Id"
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "kind": {
              "type": "string",
              "enum": [
                "prompt",
                "script",
                "analysis"
              ]
            },
            "content": {
              "$ref": "#/$defs/MarkdownContent"
            }
          },
          "required": [
            "mode",
            "artifactId",
            "baseRevisionId",
            "title",
            "kind",
            "content"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "mode": {
              "type": "string",
              "const": "revise"
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "kind": {
              "type": "string",
              "enum": [
                "image",
                "video",
                "audio"
              ]
            },
            "content": {
              "oneOf": [
                {
                  "$ref": "#/$defs/MediaReferenceContent"
                },
                {
                  "$ref": "#/$defs/LocalOutputInput"
                }
              ]
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "baseRevisionId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "mode",
            "title",
            "kind",
            "content",
            "artifactId",
            "baseRevisionId"
          ],
          "additionalProperties": false,
          "description": "已采用素材可跨请求按同会话blob交付为媒体草稿；服务端核对类型和采用事实，不自动定稿。"
        },
        {
          "type": "object",
          "properties": {
            "mode": {
              "type": "string",
              "const": "revise"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "baseRevisionId": {
              "$ref": "#/$defs/Id"
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "kind": {
              "type": "string",
              "const": "image"
            },
            "content": {
              "$ref": "#/$defs/ImageSetReviseInput"
            }
          },
          "required": [
            "mode",
            "artifactId",
            "baseRevisionId",
            "title",
            "kind",
            "content"
          ],
          "additionalProperties": false,
          "description": "对有序套图做全量重组或基于 baseRevisionId 的局部单张/多张替换（未替换页零拷贝沿用原 blobId）。"
        }
      ]
    },
    "ToolDelivery": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/DeliveryItem"
          },
          "minItems": 1,
          "maxItems": 8
        },
        "reviewGroups": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewGroupDelivery"
          },
          "minItems": 1,
          "maxItems": 8
        }
      },
      "required": [
        "items"
      ],
      "additionalProperties": false
    },
    "DeliveryReceipt": {
      "type": "object",
      "properties": {
        "receiptId": {
          "$ref": "#/$defs/Id"
        },
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "replayed": {
          "type": "boolean"
        },
        "revisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 1,
          "maxItems": 8
        },
        "deliveryClosed": {
          "const": true,
          "type": "boolean"
        },
        "reviewTargets": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "workId": {
                "$ref": "#/$defs/Id"
              },
              "groupId": {
                "$ref": "#/$defs/Id"
              },
              "itemId": {
                "$ref": "#/$defs/Id"
              },
              "itemIndex": {
                "type": "integer",
                "minimum": 0,
                "maximum": 7
              }
            },
            "required": [
              "workId",
              "groupId",
              "itemId",
              "itemIndex"
            ],
            "additionalProperties": false
          },
          "minItems": 0,
          "maxItems": 8
        }
      },
      "required": [
        "receiptId",
        "requestId",
        "replayed",
        "revisions",
        "deliveryClosed",
        "reviewTargets"
      ],
      "additionalProperties": false
    },
    "ToolPrepareProposal": {
      "type": "object",
      "properties": {
        "spec": {
          "$ref": "#/$defs/ToolProductionIntent"
        },
        "replacesProposal": {
          "$ref": "#/$defs/ProposalRef",
          "description": "仅在用户明确替换某份报价时提供其准确 ID 和 digest。服务端核对同一会话、事项、方案与制作范围后撤销指定旧 ready 报价；普通备选和其他事项不受影响。新额度不足时旧报价仍已撤销，新提案不可执行。此意图不进入媒体执行 spec。"
        }
      },
      "required": [
        "spec"
      ],
      "additionalProperties": false
    },
    "ToolReadProposal": {
      "type": "object",
      "properties": {
        "proposalId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "proposalId"
      ],
      "additionalProperties": false,
      "description": "按 ID 读取提案当前事实；归属由宿主上下文核对，输入不接受 owner/conversation。"
    },
    "ToolReadRun": {
      "type": "object",
      "properties": {
        "runId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "runId"
      ],
      "additionalProperties": false,
      "description": "按 ID 读取运行当前事实（状态、issue、费用口径）；只读，不产生业务写入。"
    },
    "ToolListProduction": {
      "type": "object",
      "properties": {
        "kind": {
          "type": "string",
          "enum": [
            "proposals",
            "runs"
          ]
        },
        "cursor": {
          "$ref": "#/$defs/Cursor"
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50,
          "default": 10
        }
      },
      "required": [
        "kind"
      ],
      "additionalProperties": false,
      "description": "分页发现当前会话的提案/运行索引；游标与既有分页同源，不接受任意过滤表达式。"
    },
    "ToolReadArtifact": {
      "type": "object",
      "description": "图片实际 image blocks；视频仅按反馈目标抽取指定毫秒帧并标注时间，模型不支持图像时明确说明。音频未有独立验证适配时不声称听过。",
      "properties": {
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "frameTimesMs": {
          "type": "array",
          "items": {
            "type": "integer",
            "minimum": 0,
            "maximum": 86400000
          },
          "minItems": 1,
          "maxItems": 8,
          "uniqueItems": true
        },
        "sequence": {
          "type": "object",
          "properties": {
            "startMs": {
              "type": "integer",
              "minimum": 0,
              "maximum": 86400000
            },
            "endMs": {
              "type": "integer",
              "minimum": 1,
              "maximum": 86400000
            },
            "crop": {
              "type": "object",
              "properties": {
                "x": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 86400000
                },
                "y": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 86400000
                },
                "width": {
                  "type": "integer",
                  "minimum": 2,
                  "maximum": 86400000
                },
                "height": {
                  "type": "integer",
                  "minimum": 2,
                  "maximum": 86400000
                }
              },
              "required": [
                "x",
                "y",
                "width",
                "height"
              ],
              "additionalProperties": false
            }
          },
          "required": [
            "startMs",
            "endMs"
          ],
          "additionalProperties": false
        },
        "viewMode": {
          "type": "string",
          "enum": [
            "frames",
            "storyboard"
          ],
          "description": "视频查看模式：frames 按毫秒时间点抽高清帧（默认）；storyboard 生成带镜头号与时码角标的 3x3 全片成片故事板网格总览（仅限获完整画面授权的视频，不替代微距/口型逐帧高清核查）。"
        }
      },
      "required": [
        "artifactId",
        "revisionId"
      ],
      "additionalProperties": false
    },
    "ExecutionInput": {
      "type": "object",
      "properties": {
        "runId": {
          "$ref": "#/$defs/Id"
        },
        "snapshotId": {
          "$ref": "#/$defs/Id"
        },
        "operationId": {
          "$ref": "#/$defs/Id"
        },
        "attemptId": {
          "$ref": "#/$defs/Id"
        },
        "requestIdentity": {
          "$ref": "#/$defs/Id"
        },
        "operation": {
          "oneOf": [
            {
              "$ref": "#/$defs/OperationSpec"
            },
            {
              "$ref": "#/$defs/LocalRenderOperation"
            }
          ]
        },
        "resolvedInputs": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "slot": {
                "type": "integer",
                "minimum": 0,
                "maximum": 47
              },
              "blobId": {
                "$ref": "#/$defs/Id"
              },
              "digest": {
                "$ref": "#/$defs/Digest"
              }
            },
            "required": [
              "slot",
              "blobId",
              "digest"
            ],
            "additionalProperties": false
          },
          "minItems": 0,
          "maxItems": 48
        },
        "resolvedProject": {
          "type": "object",
          "properties": {
            "revision": {
              "$ref": "#/$defs/RevisionRef"
            },
            "digest": {
              "$ref": "#/$defs/Digest"
            },
            "content": {
              "$ref": "#/$defs/CreativeProjectContent"
            }
          },
          "required": [
            "revision",
            "digest",
            "content"
          ],
          "additionalProperties": false
        }
      },
      "required": [
        "runId",
        "snapshotId",
        "operationId",
        "attemptId",
        "requestIdentity",
        "operation",
        "resolvedInputs"
      ],
      "additionalProperties": false,
      "description": "仅宿主到执行器；operation.model 为唯一账户/配置绑定，render 为 null。resolvedProject 为宿主核对后的冻结文件清单，执行器按 blob 读取；禁止任意脚本文本、工作区绝对路径或宿主配置。",
      "allOf": [
        {
          "if": {
            "properties": {
              "operation": {
                "type": "object",
                "properties": {
                  "kind": {
                    "type": "string",
                    "const": "render"
                  },
                  "parameters": {
                    "type": "object",
                    "properties": {
                      "assembly": {
                        "type": "string",
                        "const": "code_project"
                      }
                    },
                    "required": [
                      "assembly"
                    ]
                  }
                },
                "required": [
                  "kind",
                  "parameters"
                ]
              }
            },
            "required": [
              "operation"
            ]
          },
          "then": {
            "properties": {
              "resolvedProject": {}
            },
            "required": [
              "resolvedProject"
            ]
          }
        }
      ]
    },
    "RecoveryQuery": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "attemptId": {
              "$ref": "#/$defs/Id"
            },
            "requestIdentity": {
              "$ref": "#/$defs/Id"
            },
            "providerTaskId": {
              "anyOf": [
                {
                  "$ref": "#/$defs/ProviderTaskId"
                },
                {
                  "type": "null"
                }
              ]
            },
            "accountBinding": {
              "$ref": "#/$defs/ModelBinding"
            },
            "kind": {
              "const": "provider",
              "type": "string"
            }
          },
          "required": [
            "runId",
            "operationId",
            "attemptId",
            "requestIdentity",
            "providerTaskId",
            "accountBinding",
            "kind"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "attemptId": {
              "$ref": "#/$defs/Id"
            },
            "requestIdentity": {
              "$ref": "#/$defs/Id"
            },
            "kind": {
              "const": "local",
              "type": "string"
            }
          },
          "required": [
            "runId",
            "operationId",
            "attemptId",
            "requestIdentity",
            "kind"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ExecutionObservation": {
      "type": "object",
      "properties": {
        "observationId": {
          "$ref": "#/$defs/Id"
        },
        "attemptId": {
          "$ref": "#/$defs/Id"
        },
        "state": {
          "type": "string",
          "enum": [
            "accepted",
            "running",
            "succeeded",
            "failed",
            "cancelled",
            "unknown"
          ]
        },
        "providerTaskId": {
          "anyOf": [
            {
              "$ref": "#/$defs/ProviderTaskId"
            },
            {
              "type": "null"
            }
          ]
        },
        "blob": {
          "anyOf": [
            {
              "type": "object",
              "properties": {
                "id": {
                  "$ref": "#/$defs/Id"
                },
                "digest": {
                  "$ref": "#/$defs/Digest"
                },
                "mimeType": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100
                }
              },
              "required": [
                "id",
                "digest",
                "mimeType"
              ],
              "additionalProperties": false
            },
            {
              "type": "null"
            }
          ]
        },
        "observedAt": {
          "$ref": "#/$defs/Time"
        },
        "message": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 9600
            },
            {
              "type": "null"
            }
          ],
          "description": "有界诊断；本地执行可保留约 8KiB 真实输出尾部及退出上下文，不扩展日志或事件协议。"
        },
        "billing": {
          "anyOf": [
            {
              "$ref": "#/$defs/BillingFact"
            },
            {
              "type": "null"
            }
          ]
        },
        "usage": {
          "$ref": "#/$defs/ProviderUsage"
        },
        "recoveryExhausted": {
          "type": "boolean",
          "const": true,
          "description": "在缺少远端身份时，取消端口已经核对持久归属且暂时无可操作证据。缺省不等于已核对。"
        },
        "flowVideoStage": {
          "type": "string",
          "enum": [
            "generating_bound",
            "download_pending"
          ],
          "description": "可选：Flow 视频在途阶段信号；generating_bound 表示已绑定真实页面任务卡且仍在远端生成，download_pending 表示正在详情页导出/等待下载（须独占查询）。缺省沿用原串行语义。"
        },
        "blobs": {
          "type": "array",
          "minItems": 1,
          "maxItems": 35,
          "items": {
            "type": "object",
            "properties": {
              "id": {
                "$ref": "#/$defs/Id"
              },
              "digest": {
                "$ref": "#/$defs/Digest"
              },
              "mimeType": {
                "$ref": "#/$defs/ImageMime"
              },
              "width": {
                "type": "integer",
                "minimum": 1,
                "maximum": 8192
              },
              "height": {
                "type": "integer",
                "minimum": 1,
                "maximum": 8192
              },
              "caption": {
                "anyOf": [
                  {
                    "type": "string",
                    "maxLength": 300
                  },
                  {
                    "type": "null"
                  }
                ]
              }
            },
            "required": [
              "id",
              "digest",
              "mimeType",
              "width",
              "height"
            ],
            "additionalProperties": false
          },
          "description": "可选：当 code_project expectedMediaKind 为 image_set 时，按 outputPaths 顺序返回全部 1..35 张图片 blob 元数据。"
        }
      },
      "required": [
        "observationId",
        "attemptId",
        "state",
        "providerTaskId",
        "blob",
        "observedAt",
        "message",
        "billing"
      ],
      "additionalProperties": false
    },
    "ProviderTaskId": {
      "type": "string",
      "minLength": 1,
      "maxLength": 1024
    },
    "OperationRequest": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 31
            },
            "maxCreateAttempts": {
              "type": "integer",
              "minimum": 1,
              "maximum": 3
            },
            "kind": {
              "const": "video",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "modelSource": {
              "type": "string",
              "enum": [
                "default",
                "user_named"
              ]
            },
            "parameters": {
              "$ref": "#/$defs/VideoParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "maxCreateAttempts": {
              "type": "integer",
              "minimum": 1,
              "maximum": 3
            },
            "kind": {
              "const": "image",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "modelSource": {
              "type": "string",
              "enum": [
                "default",
                "user_named"
              ]
            },
            "parameters": {
              "$ref": "#/$defs/ImageParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "maxCreateAttempts": {
              "type": "integer",
              "minimum": 1,
              "maximum": 3
            },
            "kind": {
              "const": "speech",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "modelSource": {
              "type": "string",
              "enum": [
                "default",
                "user_named"
              ]
            },
            "parameters": {
              "$ref": "#/$defs/SpeechParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 0,
              "maxItems": 48
            },
            "maxCreateAttempts": {
              "type": "integer",
              "const": 1
            },
            "kind": {
              "const": "render",
              "type": "string"
            },
            "model": {
              "type": "null"
            },
            "parameters": {
              "$ref": "#/$defs/RenderInputParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "maxCreateAttempts": {
              "type": "integer",
              "minimum": 1,
              "maximum": 3
            },
            "kind": {
              "const": "music",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "modelSource": {
              "type": "string",
              "enum": [
                "default",
                "user_named"
              ]
            },
            "parameters": {
              "$ref": "#/$defs/MusicParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "maxCreateAttempts",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ProductionIntent": {
      "type": "object",
      "properties": {
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/OperationRequest"
          },
          "minItems": 1,
          "maxItems": 48
        },
        "finalOutput": {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "operationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        "maxSpend": {
          "$ref": "#/$defs/Money"
        },
        "inputSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ContentSourceInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "reviewInputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewInputInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "outputTarget": {
          "anyOf": [
            {
              "$ref": "#/$defs/ReviewTarget"
            },
            {
              "type": "null"
            }
          ]
        },
        "purpose": {
          "$ref": "#/$defs/CreationPurpose"
        },
        "scope": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "afterRun": {
          "type": "string",
          "enum": [
            "auto_edit_draft",
            "deliver_raw_only"
          ]
        }
      },
      "required": [
        "workId",
        "title",
        "operations",
        "finalOutput",
        "maxSpend",
        "inputSources",
        "reviewInputs",
        "purpose",
        "scope"
      ],
      "additionalProperties": false
    },
    "MessageReferences": {
      "type": "object",
      "properties": {
        "artifacts": {
          "description": "用户消息列出带入的准确修订。助手消息列出本轮显式交付及制作产物修订，输入克隆与工具中间产物仅保留在相应作品和工具记录中。",
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "maxItems": 96
        },
        "proposalIds": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "maxItems": 24
        },
        "runIds": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "maxItems": 24
        },
        "materialBatchIds": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "maxItems": 24
        }
      },
      "required": [
        "artifacts",
        "proposalIds",
        "runIds",
        "materialBatchIds"
      ],
      "additionalProperties": false
    },
    "ProposalPage": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Proposal"
          },
          "minItems": 0,
          "maxItems": 50
        },
        "nextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        },
        "watermark": {
          "$ref": "#/$defs/Cursor"
        }
      },
      "required": [
        "items",
        "nextCursor",
        "watermark"
      ],
      "additionalProperties": false
    },
    "ProposalIndexItem": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "state": {
          "type": "string",
          "enum": [
            "ready",
            "stale",
            "expired",
            "accepted"
          ]
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        },
        "expiresAt": {
          "$ref": "#/$defs/Time"
        },
        "acceptedRunId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "acceptanceBlocker": {
          "anyOf": [
            {
              "$ref": "#/$defs/AcceptanceBlocker"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "id",
        "title",
        "state",
        "revision",
        "digest",
        "expiresAt",
        "acceptedRunId",
        "acceptanceBlocker"
      ],
      "additionalProperties": false
    },
    "RunIndexItem": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "state": {
          "$ref": "#/$defs/RunState"
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        },
        "origin": {
          "$ref": "#/$defs/RunOrigin"
        }
      },
      "required": [
        "id",
        "title",
        "state",
        "revision",
        "createdAt",
        "updatedAt",
        "origin"
      ],
      "additionalProperties": false
    },
    "ProductionIndexPage": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "proposals"
            },
            "items": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/ProposalIndexItem"
              },
              "minItems": 0,
              "maxItems": 50
            },
            "nextCursor": {
              "anyOf": [
                {
                  "$ref": "#/$defs/Cursor"
                },
                {
                  "type": "null"
                }
              ]
            },
            "watermark": {
              "$ref": "#/$defs/Cursor"
            }
          },
          "required": [
            "kind",
            "items",
            "nextCursor",
            "watermark"
          ],
          "additionalProperties": false,
          "description": "索引页复用既有分页顺序、游标校验与水位语义；只分页当前会话。"
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "runs"
            },
            "items": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RunIndexItem"
              },
              "minItems": 0,
              "maxItems": 50
            },
            "nextCursor": {
              "anyOf": [
                {
                  "$ref": "#/$defs/Cursor"
                },
                {
                  "type": "null"
                }
              ]
            },
            "watermark": {
              "$ref": "#/$defs/Cursor"
            }
          },
          "required": [
            "kind",
            "items",
            "nextCursor",
            "watermark"
          ],
          "additionalProperties": false,
          "description": "索引页复用既有分页顺序、游标校验与水位语义；只分页当前会话。"
        }
      ],
      "description": "索引页复用既有分页顺序、游标校验与水位语义；只分页当前会话。"
    },
    "BillingFact": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "authoritative",
              "type": "string"
            },
            "billingFactId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 256
            },
            "sourceRevision": {
              "type": "string",
              "pattern": "^(0|[1-9][0-9]{0,39})$"
            },
            "netAmount": {
              "$ref": "#/$defs/Money"
            },
            "final": {
              "type": "boolean"
            },
            "evidenceId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "billingFactId",
            "sourceRevision",
            "netAmount",
            "final",
            "evidenceId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "unverified",
              "type": "string"
            },
            "reportedNetAmount": {
              "anyOf": [
                {
                  "$ref": "#/$defs/Money"
                },
                {
                  "type": "null"
                }
              ]
            },
            "evidenceId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "reportedNetAmount",
            "evidenceId"
          ],
          "additionalProperties": false
        }
      ],
      "description": "账务事实针对外层 attempt。authoritative 使用可核实的供应商累计净费用、稳定事实ID、可比较的供应商修订；无证据则 unverified，不能由轮询次数或到达时间合成权威版本。"
    },
    "FeedbackNote": {
      "type": "object",
      "properties": {
        "applied": {
          "type": "boolean",
          "const": false
        },
        "disposition": {
          "type": "string",
          "enum": [
            "noted",
            "next_version"
          ]
        },
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "contentSource": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "applied",
        "disposition",
        "workId",
        "contentSource"
      ],
      "additionalProperties": false
    },
    "ProviderModelId": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "pattern": "^[A-Za-z0-9][A-Za-z0-9._/:-]{0,199}$",
      "description": "供应商型号标识；比业务 Id 宽，允许点、斜杠等型号字符，仍不含空白。"
    },
    "UserProfile": {
      "type": "object",
      "properties": {
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "displayName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 80
        },
        "bio": {
          "type": "string",
          "minLength": 0,
          "maxLength": 500
        }
      },
      "required": [
        "revision",
        "displayName",
        "bio"
      ],
      "additionalProperties": false
    },
    "SaveUserProfile": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "displayName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 80
        },
        "bio": {
          "type": "string",
          "minLength": 0,
          "maxLength": 500
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "displayName",
        "bio"
      ],
      "additionalProperties": false
    },
    "SaveUserProfileReceipt": {
      "type": "object",
      "properties": {
        "profile": {
          "$ref": "#/$defs/UserProfile"
        },
        "replayed": {
          "type": "boolean"
        }
      },
      "required": [
        "profile",
        "replayed"
      ],
      "additionalProperties": false
    },
    "ImportedConfiguration": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "kind": {
          "type": "string",
          "enum": [
            "text",
            "image",
            "video",
            "speech",
            "material",
            "trend"
          ]
        },
        "name": {
          "type": "string"
        },
        "endpoint": {
          "type": "string"
        },
        "modelId": {
          "type": [
            "string",
            "null"
          ]
        },
        "apiKey": {
          "description": "启动建连使用文件中的真实值；HTTP 读取视图不回传明文，恒为 null。",
          "type": [
            "string",
            "null"
          ]
        },
        "details": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [
        "id",
        "kind",
        "name",
        "endpoint",
        "modelId",
        "apiKey",
        "details"
      ]
    },
    "ImportedSettings": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/ImportedConfiguration"
      },
      "description": "尚未迁为可执行连接的旧配置，只供设置页面查看，不进入能力目录。"
    },
    "ConnectionModel": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "kind": {
          "enum": [
            "text",
            "image",
            "video",
            "speech",
            "music"
          ]
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "modelId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "features": {
          "type": "array",
          "items": {
            "type": "string",
            "maxLength": 200
          }
        },
        "contextWindowTokens": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 1
        },
        "maxOutputTokens": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 1
        },
        "enabled": {
          "type": "boolean"
        },
        "isDefault": {
          "type": "boolean"
        },
        "baseUrl": {
          "type": [
            "string",
            "null"
          ],
          "description": "型号专用接口；省略或 null 使用连接默认地址。合并同一凭据的历史不同接口时保留原目标。"
        },
        "thinkingLevel": {
          "description": "文本型号的推理档位；省略等同 default（Pi 原生默认，按该型号能力夹取）。非文本型号不保存具体档位。",
          "anyOf": [
            {
              "$ref": "#/$defs/ThinkingLevel"
            },
            {
              "const": "default"
            }
          ]
        }
      },
      "required": [
        "id",
        "kind",
        "name",
        "modelId",
        "features",
        "contextWindowTokens",
        "maxOutputTokens",
        "enabled",
        "isDefault"
      ],
      "additionalProperties": false
    },
    "ProviderConnection": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "protocol": {
          "description": "OpenAI Responses、OpenAI 兼容 Chat Completions 和 Anthropic Messages 可承载文本。方舟支持文本、图片、视频，MiniMax 支持文本、配音、视频，万相和 Google Colab（LTX-2.5）沿媒体执行端口承载视频，Google Flow 云端浏览器（flow-browser）经本机受限 Unix Socket 承载视频与音乐。具体用途以已实现的协议适配器为准。",
          "enum": [
            "openai",
            "openai-chat-completions",
            "anthropic-messages",
            "ark",
            "minimax",
            "wan",
            "colab",
            "flow-browser"
          ]
        },
        "baseUrl": {
          "type": "string",
          "minLength": 1
        },
        "apiKey": {
          "type": [
            "string",
            "null"
          ],
          "description": "读取时恒为 null，不回传明文 Key；保存时 null 表示保留已存 Key。"
        },
        "credentialConfigured": {
          "type": "boolean",
          "description": "读取时表示凭据或托管连接是否就绪（普通连接为是否已保存 API Key，flow-browser 为服务端已绑定本机 UDS 云端浏览器侧车）；保存时由服务端重算，客户端传值被忽略。"
        },
        "enabled": {
          "type": "boolean"
        },
        "models": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ConnectionModel"
          }
        }
      },
      "required": [
        "id",
        "name",
        "protocol",
        "baseUrl",
        "apiKey",
        "credentialConfigured",
        "enabled",
        "models"
      ],
      "additionalProperties": false
    },
    "ProviderConnectionSettings": {
      "type": "object",
      "properties": {
        "revision": {
          "type": "integer",
          "minimum": 0
        },
        "connections": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ProviderConnection"
          }
        },
        "modelStatuses": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "modelEntryId": {
                "type": "string",
                "minLength": 1
              },
              "unavailableReason": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "thinking": {
                "description": "只读推理能力：null 表示精确身份未核实或该条目不是文本，不等于不支持推理；已知非推理为 levels:[off]。",
                "anyOf": [
                  {
                    "$ref": "#/$defs/TextModelThinking"
                  },
                  {
                    "type": "null"
                  }
                ]
              },
              "textCapability": {
                "description": "当前文本型号身份的只读能力。",
                "$ref": "#/$defs/TextModelCapability"
              },
              "textExecution": {
                "description": "当前可执行配置的注册值。停用、缺项或未接入时为 null。",
                "anyOf": [
                  {
                    "$ref": "#/$defs/TextModelExecution"
                  },
                  {
                    "type": "null"
                  }
                ]
              }
            },
            "required": [
              "modelEntryId",
              "unavailableReason",
              "thinking"
            ],
            "additionalProperties": false
          }
        }
      },
      "required": [
        "revision",
        "connections",
        "modelStatuses"
      ],
      "additionalProperties": false
    },
    "SaveProviderConnection": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0
        },
        "connection": {
          "$ref": "#/$defs/ProviderConnection"
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "connection"
      ],
      "additionalProperties": false
    },
    "SaveProviderConnectionReceipt": {
      "type": "object",
      "properties": {
        "revision": {
          "type": "integer",
          "minimum": 0
        },
        "replayed": {
          "type": "boolean"
        }
      },
      "required": [
        "revision",
        "replayed"
      ],
      "additionalProperties": false
    },
    "RemoveProviderConnection": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0
        },
        "connectionId": {
          "type": "string",
          "minLength": 1
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "connectionId"
      ],
      "additionalProperties": false
    },
    "RemoveProviderConnectionReceipt": {
      "type": "object",
      "properties": {
        "revision": {
          "type": "integer",
          "minimum": 0
        },
        "replayed": {
          "type": "boolean"
        }
      },
      "required": [
        "revision",
        "replayed"
      ],
      "additionalProperties": false
    },
    "AvailableProviderModels": {
      "type": "object",
      "properties": {
        "models": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ProviderDirectoryModel"
          }
        },
        "hasMore": {
          "type": "boolean"
        },
        "syncedAt": {
          "type": "string",
          "format": "date-time"
        }
      },
      "required": [
        "models",
        "hasMore",
        "syncedAt"
      ],
      "additionalProperties": false
    },
    "ProviderDirectoryModel": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "name": {
          "type": "string"
        },
        "kinds": {
          "type": "array",
          "items": {
            "enum": [
              "text",
              "image",
              "video",
              "speech",
              "music"
            ]
          },
          "uniqueItems": true
        },
        "status": {
          "enum": [
            "listed",
            "retiring",
            "retired"
          ]
        },
        "contextWindowTokens": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 1
        },
        "maxOutputTokens": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 1
        },
        "textCapability": {
          "description": "该目录的协议、根地址和型号 ID 对应的文本能力与建议。旧客户端容量字段仍保留。",
          "$ref": "#/$defs/TextModelCapability"
        }
      },
      "required": [
        "id",
        "name",
        "kinds",
        "status",
        "contextWindowTokens",
        "maxOutputTokens"
      ],
      "additionalProperties": false
    },
    "ThinkingLevel": {
      "description": "Pi 1.4.0 的具体推理档位；不含配置侧的 default 语义。实际可用档位由型号能力决定。",
      "enum": [
        "off",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max"
      ]
    },
    "WorkStage": {
      "type": "string",
      "enum": [
        "content",
        "plan",
        "video"
      ],
      "description": "仅旧固定阶段历史读取；新作品只写 reviewGroups。"
    },
    "ContentSource": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "artifact_revision",
              "type": "string"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            },
            "digest": {
              "$ref": "#/$defs/Digest"
            }
          },
          "required": [
            "kind",
            "artifactId",
            "revisionId",
            "digest"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "message_text",
              "type": "string"
            },
            "messageId": {
              "$ref": "#/$defs/Id"
            },
            "text": {
              "type": "string",
              "minLength": 1,
              "maxLength": 32000
            },
            "author": {
              "type": "string",
              "enum": [
                "user",
                "assistant"
              ]
            }
          },
          "required": [
            "kind",
            "messageId",
            "text",
            "author"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ContentSourceInput": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "artifact_revision",
              "type": "string"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            },
            "digest": {
              "$ref": "#/$defs/Digest"
            }
          },
          "required": [
            "kind",
            "artifactId",
            "revisionId",
            "digest"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "const": "message_text",
              "type": "string"
            },
            "messageId": {
              "$ref": "#/$defs/Id"
            },
            "text": {
              "type": "string",
              "minLength": 1,
              "maxLength": 32000
            }
          },
          "required": [
            "kind",
            "messageId",
            "text"
          ],
          "additionalProperties": false
        }
      ]
    },
    "DeliveryItemSource": {
      "type": "object",
      "properties": {
        "kind": {
          "const": "delivery_item",
          "type": "string"
        },
        "itemIndex": {
          "type": "integer",
          "minimum": 0,
          "maximum": 7,
          "description": "仅限同一次 deliver_artifacts 事务内使用：指向本批第 itemIndex 项同 work 的 content 主稿；保存时解析为真实内容修订，不落库。"
        }
      },
      "required": [
        "kind",
        "itemIndex"
      ],
      "additionalProperties": false
    },
    "StageConfirmation": {
      "type": "object",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "action": {
          "type": "string",
          "enum": [
            "approve_content",
            "approve_content_continue",
            "approve_plan",
            "finalize_video"
          ]
        },
        "subject": {
          "$ref": "#/$defs/ContentSourceInput"
        },
        "next": {
          "const": "prepare_production",
          "type": "string",
          "description": "仅 approve_plan 可带：记录方案认可的同时，就这份准确方案排一次准备制作的请求；报价与授权仍由提案确认完成，不是本字段的许可。"
        }
      },
      "required": [
        "workId",
        "action",
        "subject"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "next": {
                "const": "prepare_production"
              }
            },
            "required": [
              "next"
            ]
          },
          "then": {
            "properties": {
              "action": {
                "const": "approve_plan"
              }
            }
          }
        }
      ],
      "description": "仅旧确认记录与旧 Pi 历史读取；新消息使用 ReviewConfirmation。"
    },
    "WorkStageView": {
      "type": "object",
      "properties": {
        "stage": {
          "$ref": "#/$defs/WorkStage"
        },
        "draft": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        },
        "approved": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        },
        "approvedAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        },
        "confirmationId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "upstreamStale": {
          "type": "boolean"
        },
        "proposalId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "runId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "confirmationAction": {
          "anyOf": [
            {
              "type": "string",
              "enum": [
                "approve_content",
                "approve_content_continue",
                "approve_plan",
                "finalize_video"
              ]
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "stage",
        "draft",
        "approved",
        "approvedAt",
        "confirmationId",
        "confirmationAction",
        "upstreamStale",
        "proposalId",
        "runId"
      ],
      "additionalProperties": false
    },
    "Work": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "reviewGroups": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewGroup"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        },
        "editJobId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "id",
        "title",
        "revision",
        "reviewGroups",
        "createdAt",
        "updatedAt"
      ],
      "additionalProperties": false
    },
    "MaterialQuery": {
      "type": "object",
      "properties": {
        "provider": {
          "$ref": "#/$defs/MaterialProvider"
        },
        "kind": {
          "type": "string",
          "enum": [
            "image",
            "video",
            "audio"
          ]
        },
        "query": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 10
        }
      },
      "required": [
        "provider",
        "kind",
        "query",
        "limit"
      ],
      "additionalProperties": false
    },
    "MaterialBatch": {
      "type": "object",
      "properties": {
        "batchId": {
          "$ref": "#/$defs/Id"
        },
        "workId": {
          "$ref": "#/$defs/Id",
          "description": "搜索时关联的创作；独立聊天找素材时省略。采用沿用原批次的归属。"
        },
        "revision": {
          "type": "integer",
          "const": 1
        },
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "toolCallId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "query": {
          "$ref": "#/$defs/MaterialQuery"
        },
        "retrievedAt": {
          "$ref": "#/$defs/Time"
        },
        "results": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/MaterialCandidate"
          },
          "maxItems": 10
        },
        "messageId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "batchId",
        "revision",
        "requestId",
        "toolCallId",
        "query",
        "retrievedAt",
        "results",
        "messageId"
      ],
      "additionalProperties": false
    },
    "MaterialBatchIndexItem": {
      "type": "object",
      "properties": {
        "batchId": {
          "$ref": "#/$defs/Id"
        },
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "messageId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "query": {
          "$ref": "#/$defs/MaterialQuery"
        },
        "retrievedAt": {
          "$ref": "#/$defs/Time"
        },
        "resultCount": {
          "type": "integer",
          "minimum": 0,
          "maximum": 10
        }
      },
      "required": [
        "batchId",
        "requestId",
        "messageId",
        "query",
        "retrievedAt",
        "resultCount"
      ],
      "additionalProperties": false
    },
    "StageDraft": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "workId": {
              "$ref": "#/$defs/Id"
            },
            "stage": {
              "const": "content",
              "type": "string"
            },
            "itemIndex": {
              "type": "integer",
              "minimum": 0,
              "maximum": 7
            },
            "source": {
              "type": "null"
            },
            "proposalRef": {
              "type": "null"
            }
          },
          "required": [
            "workId",
            "stage",
            "itemIndex",
            "source",
            "proposalRef"
          ],
          "additionalProperties": false,
          "description": "内容草稿：新写或修改的正文均使用 source:null、proposalRef:null；修改基准由对应 item.baseRevisionId 指定。"
        },
        {
          "type": "object",
          "properties": {
            "workId": {
              "$ref": "#/$defs/Id"
            },
            "stage": {
              "const": "plan",
              "type": "string"
            },
            "itemIndex": {
              "type": "integer",
              "minimum": 0,
              "maximum": 7
            },
            "source": {
              "anyOf": [
                {
                  "$ref": "#/$defs/ContentSourceInput"
                },
                {
                  "$ref": "#/$defs/DeliveryItemSource"
                }
              ],
              "description": "指向这条视频采用的内容：既有内容修订/消息文本，或仅限本批交付的 delivery_item 临时引用（解析后不留 itemIndex）。"
            },
            "proposalRef": {
              "anyOf": [
                {
                  "$ref": "#/$defs/ProposalRef"
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "required": [
            "workId",
            "stage",
            "itemIndex",
            "source",
            "proposalRef"
          ],
          "additionalProperties": false,
          "description": "画面声音方案：source 指向这条视频采用的内容；有有效制作提案时填 proposalRef，否则 null。"
        }
      ],
      "description": "仅旧交付历史读取；新交付使用 reviewGroups。"
    },
    "ToolStartWork": {
      "type": "object",
      "description": "明确开始视频作品；title-only 保持原行为。可选 adoptContent 引用用户明确采用的已存在准确文本修订或消息，宿主核对归属与文本来源，并以当前真实用户来源在同一事务创建作品、内容采用组/事项及该 work 的真实确认。只引用原文，不复制稿件，不复用独立稿 confirmationId 作为 work 审批，不自动制作；认可来源消息/身份由宿主注入。",
      "properties": {
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "adoptContent": {
          "$ref": "#/$defs/ContentSourceInput"
        }
      },
      "required": [
        "title"
      ],
      "additionalProperties": false
    },
    "ToolReadWork": {
      "type": "object",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "activate": {
          "type": "boolean",
          "description": "true 时把这条创作明确选为本回合后续原生工具的工作区；缺省 false 只读，不改变写入目标。"
        }
      },
      "required": [
        "workId"
      ],
      "additionalProperties": false
    },
    "ToolConfirmStage": {
      "type": "object",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "action": {
          "type": "string",
          "enum": [
            "approve_content",
            "approve_content_continue",
            "approve_plan",
            "finalize_video"
          ]
        },
        "subject": {
          "$ref": "#/$defs/ContentSourceInput"
        }
      },
      "required": [
        "workId",
        "action",
        "subject"
      ],
      "additionalProperties": false,
      "description": "仅旧 Pi 工具历史读取，不向新回合注册 confirm_stage。"
    },
    "ToolReadMaterialBatch": {
      "type": "object",
      "properties": {
        "batchId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "batchId"
      ],
      "additionalProperties": false
    },
    "ToolRecordWorkFeedback": {
      "type": "object",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "artifactId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "baseRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "segment": {
          "type": "object",
          "properties": {
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "segmentId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "runId",
            "segmentId"
          ],
          "additionalProperties": false,
          "description": "意见针对的那次运行片段；与请求 target.segment 同构。"
        }
      },
      "required": [
        "workId",
        "artifactId",
        "baseRevisionId"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "artifactId": {
                "not": {
                  "type": "null"
                }
              }
            },
            "required": [
              "artifactId"
            ]
          },
          "then": {
            "properties": {
              "baseRevisionId": {
                "not": {
                  "type": "null"
                }
              }
            },
            "required": [
              "baseRevisionId"
            ]
          }
        },
        {
          "if": {
            "properties": {
              "artifactId": {
                "type": "null"
              }
            },
            "required": [
              "artifactId"
            ]
          },
          "then": {
            "properties": {
              "baseRevisionId": {
                "type": "null"
              }
            }
          }
        }
      ]
    },
    "ToolOperationRequest": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 31
            },
            "kind": {
              "const": "video",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "modelSource": {
              "type": "string",
              "enum": [
                "default",
                "user_named"
              ]
            },
            "parameters": {
              "$ref": "#/$defs/VideoParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "kind": {
              "const": "image",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "modelSource": {
              "type": "string",
              "enum": [
                "default",
                "user_named"
              ]
            },
            "parameters": {
              "$ref": "#/$defs/ImageParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "kind": {
              "const": "speech",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "modelSource": {
              "type": "string",
              "enum": [
                "default",
                "user_named"
              ]
            },
            "parameters": {
              "$ref": "#/$defs/SpeechParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 0,
              "maxItems": 48
            },
            "kind": {
              "const": "render",
              "type": "string"
            },
            "model": {
              "type": "null"
            },
            "parameters": {
              "$ref": "#/$defs/RenderInputParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            },
            "inputs": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/InputRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "kind": {
              "const": "music",
              "type": "string"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "modelSource": {
              "type": "string",
              "enum": [
                "default",
                "user_named"
              ]
            },
            "parameters": {
              "$ref": "#/$defs/MusicParameters"
            }
          },
          "required": [
            "operationId",
            "outputSlot",
            "inputs",
            "kind",
            "model",
            "parameters"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ToolProductionIntent": {
      "type": "object",
      "properties": {
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ToolOperationRequest"
          },
          "minItems": 1,
          "maxItems": 48
        },
        "finalOutput": {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "operationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        "maxSpend": {
          "$ref": "#/$defs/Money"
        },
        "inputSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ContentSourceInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "reviewInputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewInputInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "outputTarget": {
          "anyOf": [
            {
              "$ref": "#/$defs/ReviewTarget"
            },
            {
              "type": "null"
            }
          ]
        },
        "purpose": {
          "$ref": "#/$defs/CreationPurpose"
        },
        "scope": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "afterRun": {
          "type": "string",
          "enum": [
            "auto_edit_draft",
            "deliver_raw_only"
          ]
        }
      },
      "required": [
        "workId",
        "title",
        "operations",
        "finalOutput",
        "maxSpend",
        "inputSources",
        "reviewInputs",
        "purpose",
        "scope"
      ],
      "additionalProperties": false
    },
    "LibraryVideo": {
      "type": "object",
      "description": "作品库条目：一次用户定稿的最终视频修订。entry identity 是 video.revisionId；plan/content 是该视频制作时冻结的方案与内容来源，缺失为 null（历史无准确来源时不拿当前稿补齐），不随 work 当前稿变化。",
      "properties": {
        "video": {
          "$ref": "#/$defs/RevisionRef"
        },
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "conversationId": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "finalizedAt": {
          "$ref": "#/$defs/Time"
        },
        "plan": {
          "anyOf": [
            {
              "$ref": "#/$defs/RevisionRef"
            },
            {
              "type": "null"
            }
          ]
        },
        "content": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        },
        "originMessageId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "narrationText": {
          "type": [
            "string",
            "null"
          ],
          "description": "该视频实际采用的可追溯独立旁白，沿音轨及不可变制作快照读取；复用保留原来源，多段按播放顺序换行。无逐字记录或来源不完整为 null，不从方案正文推测。"
        },
        "audioSummary": {
          "$ref": "#/$defs/AudioSummary"
        },
        "projectFiles": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibraryProjectFile"
          },
          "minItems": 0,
          "maxItems": 256,
          "description": "定稿来源链上各封存工程的文件清单（准确 relativePath，每行 project 指明所属工程，按来源项目分组）；多工程合成时最终主工程可为空而清单非空，供跨会话选材核对。"
        },
        "project": {
          "anyOf": [
            {
              "$ref": "#/$defs/RevisionRef"
            },
            {
              "type": "null"
            }
          ]
        },
        "materials": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibraryMaterial"
          },
          "minItems": 0,
          "maxItems": 128
        },
        "reviewSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "provenanceStatus": {
          "type": "string",
          "enum": [
            "recorded",
            "not_recorded"
          ],
          "description": "not_recorded 表示历史当时未记录完整工程/素材来源；null/[] 不从当前 head 补齐。"
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0
        }
      },
      "required": [
        "video",
        "workId",
        "conversationId",
        "title",
        "finalizedAt",
        "plan",
        "content",
        "originMessageId",
        "narrationText",
        "project",
        "materials",
        "reviewSources",
        "provenanceStatus",
        "projectFiles"
      ],
      "additionalProperties": false
    },
    "LibraryVideoPage": {
      "type": "object",
      "description": "作品库分页；按首次定稿时间倒序、revisionId 稳定排序，条目按 video.revisionId 去重（重复定稿不顶到最前）。库在进入时整页读取，没有事件水印。",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibraryVideo"
          },
          "minItems": 0,
          "maxItems": 50
        },
        "nextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "items",
        "nextCursor"
      ],
      "additionalProperties": false
    },
    "MaterialProvider": {
      "type": "string",
      "enum": [
        "pexels",
        "pixabay",
        "unsplash",
        "coverr",
        "wikimedia",
        "nasa",
        "met",
        "cleveland",
        "archive",
        "freetouse",
        "incompetech"
      ],
      "description": "已适配的免费素材来源；可用性以启用配置、实际下载结果与许可为准，目录成功不代表采用成功。"
    },
    "KeyedMaterialSettings": {
      "type": "object",
      "properties": {
        "serviceId": {
          "type": "string",
          "enum": [
            "pixabay",
            "unsplash",
            "coverr"
          ]
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        },
        "credentialConfigured": {
          "type": "boolean"
        },
        "writeUnavailableReason": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 300
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "serviceId",
        "revision",
        "enabled",
        "credentialConfigured",
        "writeUnavailableReason"
      ],
      "additionalProperties": false
    },
    "KeylessMaterialSettings": {
      "type": "object",
      "properties": {
        "serviceId": {
          "type": "string",
          "enum": [
            "wikimedia",
            "nasa",
            "met",
            "cleveland",
            "archive",
            "freetouse",
            "incompetech",
            "douyin-music",
            "tiktok-sounds"
          ]
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        },
        "writeUnavailableReason": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 300
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "serviceId",
        "revision",
        "enabled",
        "writeUnavailableReason"
      ],
      "additionalProperties": false
    },
    "SaveKeylessServiceSettings": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "enabled": {
          "type": "boolean"
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "enabled"
      ],
      "additionalProperties": false,
      "description": "免 Key 素材服务（wikimedia/nasa/met/cleveland/archive）与 newsnow 之外的 keyless 保存体；只改启停。"
    },
    "AudioSummary": {
      "type": "object",
      "properties": {
        "original": {
          "type": "array",
          "maxItems": 36,
          "items": {
            "type": "object",
            "properties": {
              "segmentId": {
                "$ref": "#/$defs/Id"
              },
              "gain": {
                "type": "number",
                "minimum": 0,
                "maximum": 1
              },
              "sourceText": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "textCoverage": {
                "type": "string",
                "enum": [
                  "full_source",
                  "source_excerpt",
                  "unknown",
                  "muted"
                ]
              }
            },
            "required": [
              "segmentId",
              "gain",
              "sourceText",
              "textCoverage"
            ],
            "additionalProperties": false
          }
        },
        "music": {
          "anyOf": [
            {
              "type": "object",
              "properties": {
                "source": {
                  "anyOf": [
                    {
                      "$ref": "#/$defs/MediaProvenance"
                    },
                    {
                      "type": "null"
                    }
                  ]
                },
                "sourceStartMs": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 86400000
                },
                "sourceDurationMs": {
                  "type": "integer",
                  "minimum": 1,
                  "maximum": 86400000
                },
                "timelineStartMs": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 1800000
                },
                "playDurationMs": {
                  "type": "integer",
                  "minimum": 1,
                  "maximum": 1800000
                },
                "repeat": {
                  "type": "boolean"
                },
                "gain": {
                  "type": "number",
                  "minimum": 0,
                  "maximum": 1
                },
                "fadeInMs": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 1800000
                },
                "fadeOutMs": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 1800000
                },
                "duckUnderNarration": {
                  "type": "boolean"
                },
                "windows": {
                  "type": "array",
                  "items": {
                    "type": "object",
                    "properties": {
                      "offsetMs": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 1799999
                      },
                      "durationMs": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 1800000
                      },
                      "timelineStartMs": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 1799999
                      }
                    },
                    "required": [
                      "offsetMs",
                      "durationMs",
                      "timelineStartMs"
                    ],
                    "additionalProperties": false
                  },
                  "minItems": 1,
                  "maxItems": 24
                },
                "inputSlot": {
                  "type": "integer",
                  "minimum": 0
                },
                "registeredName": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 240
                }
              },
              "required": [
                "source",
                "sourceStartMs",
                "sourceDurationMs",
                "timelineStartMs",
                "playDurationMs",
                "repeat",
                "gain",
                "fadeInMs",
                "fadeOutMs",
                "duckUnderNarration"
              ],
              "additionalProperties": false
            },
            {
              "type": "null"
            }
          ]
        },
        "narration": {
          "anyOf": [
            {
              "type": "object",
              "properties": {
                "text": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "providerName": {
                  "anyOf": [
                    {
                      "type": "string",
                      "minLength": 1,
                      "maxLength": 200
                    },
                    {
                      "type": "null"
                    }
                  ]
                },
                "modelName": {
                  "anyOf": [
                    {
                      "type": "string",
                      "minLength": 1,
                      "maxLength": 200
                    },
                    {
                      "type": "null"
                    }
                  ]
                },
                "voiceName": {
                  "anyOf": [
                    {
                      "type": "string",
                      "minLength": 1,
                      "maxLength": 200
                    },
                    {
                      "type": "null"
                    }
                  ]
                },
                "timelineStartMs": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 1800000
                },
                "gain": {
                  "type": "number",
                  "minimum": 0,
                  "maximum": 1
                }
              },
              "required": [
                "text",
                "providerName",
                "modelName",
                "voiceName",
                "timelineStartMs",
                "gain"
              ],
              "additionalProperties": false
            },
            {
              "type": "null"
            }
          ]
        },
        "musicState": {
          "type": "string",
          "enum": [
            "none",
            "muted",
            "active",
            "empty",
            "unknown"
          ]
        }
      },
      "required": [
        "original",
        "music",
        "narration"
      ],
      "additionalProperties": false,
      "description": "从不可变spec与精确生成来源计算的只读声音摘要，不独立持久化。独立配音、原声与音乐分别保留证据；未知原声不清空已知配音，歌曲不算旁白。"
    },
    "LegacyWork": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "stage": {
          "$ref": "#/$defs/WorkStage"
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "stages": {
          "type": "object",
          "properties": {
            "content": {
              "$ref": "#/$defs/WorkStageView"
            },
            "plan": {
              "$ref": "#/$defs/WorkStageView"
            },
            "video": {
              "$ref": "#/$defs/WorkStageView"
            }
          },
          "required": [
            "content",
            "plan",
            "video"
          ],
          "additionalProperties": false
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        }
      },
      "required": [
        "id",
        "title",
        "stage",
        "revision",
        "stages",
        "createdAt",
        "updatedAt"
      ],
      "additionalProperties": false,
      "description": "仅历史读取/旧测试输入：0.1.32 的 Work；新写入不使用此形状。"
    },
    "LegacyMessageInput": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 32000
        },
        "target": {
          "anyOf": [
            {
              "$ref": "#/$defs/Target"
            },
            {
              "type": "null"
            }
          ]
        },
        "skillId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "proposalRef": {
          "anyOf": [
            {
              "$ref": "#/$defs/ProposalRef"
            },
            {
              "type": "null"
            }
          ]
        },
        "mode": {
          "type": "string",
          "enum": [
            "new",
            "steer"
          ]
        },
        "steerRequestId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "stageConfirmation": {
          "anyOf": [
            {
              "$ref": "#/$defs/StageConfirmation"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "commandId",
        "text",
        "target",
        "skillId",
        "proposalRef",
        "mode",
        "steerRequestId"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "mode": {
                "const": "steer"
              }
            }
          },
          "then": {
            "properties": {
              "steerRequestId": {
                "$ref": "#/$defs/Id"
              },
              "proposalRef": {
                "type": "null"
              }
            }
          },
          "else": {
            "properties": {
              "steerRequestId": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "proposalRef": {
                "type": "object"
              }
            }
          },
          "then": {
            "properties": {
              "target": {
                "type": "null"
              },
              "skillId": {
                "type": "null"
              },
              "mode": {
                "const": "new"
              },
              "steerRequestId": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "stageConfirmation": {
                "type": "object"
              }
            },
            "required": [
              "stageConfirmation"
            ]
          },
          "then": {
            "properties": {
              "mode": {
                "const": "new"
              },
              "steerRequestId": {
                "type": "null"
              },
              "proposalRef": {
                "type": "null"
              },
              "target": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "stageConfirmation": {
                "type": "object",
                "properties": {
                  "action": {
                    "not": {
                      "const": "approve_content_continue"
                    }
                  }
                },
                "required": [
                  "action"
                ]
              }
            },
            "required": [
              "stageConfirmation"
            ]
          },
          "then": {
            "properties": {
              "skillId": {
                "type": "null"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "stageConfirmation": {
                "type": "object",
                "properties": {
                  "action": {
                    "enum": [
                      "approve_plan",
                      "finalize_video"
                    ]
                  }
                },
                "required": [
                  "action"
                ]
              }
            },
            "required": [
              "stageConfirmation"
            ]
          },
          "then": {
            "properties": {
              "stageConfirmation": {
                "type": "object",
                "properties": {
                  "subject": {
                    "type": "object",
                    "properties": {
                      "kind": {
                        "const": "artifact_revision"
                      }
                    },
                    "required": [
                      "kind"
                    ]
                  }
                },
                "required": [
                  "subject"
                ]
              }
            }
          }
        }
      ],
      "description": "仅历史读取/旧测试输入：0.1.32 的 MessageInput；新写入不使用此形状。"
    },
    "LegacyProductionSpec": {
      "type": "object",
      "properties": {
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "inputRevisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 8
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/OperationSpec"
          },
          "minItems": 1,
          "maxItems": 48
        },
        "finalOutput": {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "operationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        "maxSpend": {
          "$ref": "#/$defs/Money"
        }
      },
      "required": [
        "workId",
        "title",
        "inputRevisions",
        "operations",
        "finalOutput",
        "maxSpend"
      ],
      "additionalProperties": false,
      "description": "仅历史读取/旧测试输入：0.1.32 的 ProductionSpec；新写入不使用此形状。"
    },
    "LegacyProductionIntent": {
      "type": "object",
      "properties": {
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "inputRevisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 8
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/OperationRequest"
          },
          "minItems": 1,
          "maxItems": 48
        },
        "finalOutput": {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "operationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        "maxSpend": {
          "$ref": "#/$defs/Money"
        }
      },
      "required": [
        "workId",
        "title",
        "inputRevisions",
        "operations",
        "finalOutput",
        "maxSpend"
      ],
      "additionalProperties": false,
      "description": "仅历史读取/旧测试输入：0.1.32 的 ProductionIntent；新写入不使用此形状。"
    },
    "LegacyToolProductionIntent": {
      "type": "object",
      "properties": {
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "inputRevisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 8
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ToolOperationRequest"
          },
          "minItems": 1,
          "maxItems": 48
        },
        "finalOutput": {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "operationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        "maxSpend": {
          "$ref": "#/$defs/Money"
        }
      },
      "required": [
        "workId",
        "title",
        "inputRevisions",
        "operations",
        "finalOutput",
        "maxSpend"
      ],
      "additionalProperties": false,
      "description": "仅历史读取/旧测试输入：0.1.32 的 ToolProductionIntent；新写入不使用此形状。"
    },
    "LegacyPrepareProposal": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "spec": {
          "$ref": "#/$defs/LegacyProductionIntent"
        },
        "planSource": {
          "$ref": "#/$defs/RevisionRef",
          "description": "准备已交付方案的制作时，引用该作品当前方案的准确修订；无需复制方案或重新认可。不作为媒体输入。"
        },
        "replacesProposal": {
          "$ref": "#/$defs/ProposalRef",
          "description": "仅在用户明确替换某份报价时提供其准确 ID 和 digest。服务端核对同一会话、事项、方案与制作范围后撤销指定旧 ready 报价；普通备选和其他事项不受影响。新额度不足时旧报价仍已撤销，新提案不可执行。此意图不进入媒体执行 spec。"
        }
      },
      "required": [
        "commandId",
        "spec"
      ],
      "additionalProperties": false,
      "description": "仅历史读取/旧测试输入：0.1.32 的 PrepareProposal；新写入不使用此形状。"
    },
    "LegacyToolPrepareProposal": {
      "type": "object",
      "properties": {
        "spec": {
          "$ref": "#/$defs/LegacyToolProductionIntent"
        },
        "planSource": {
          "$ref": "#/$defs/RevisionRef",
          "description": "准备已交付方案的制作时，引用该作品当前方案的准确修订；无需复制方案或重新认可。不作为媒体输入。"
        },
        "replacesProposal": {
          "$ref": "#/$defs/ProposalRef",
          "description": "仅在用户明确替换某份报价时提供其准确 ID 和 digest。服务端核对同一会话、事项、方案与制作范围后撤销指定旧 ready 报价；普通备选和其他事项不受影响。新额度不足时旧报价仍已撤销，新提案不可执行。此意图不进入媒体执行 spec。"
        }
      },
      "required": [
        "spec"
      ],
      "additionalProperties": false,
      "description": "仅历史读取/旧测试输入：0.1.32 的 ToolPrepareProposal；新写入不使用此形状。"
    },
    "LegacyToolDelivery": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/DeliveryItem"
          },
          "minItems": 1,
          "maxItems": 8
        },
        "stageDrafts": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/StageDraft"
          },
          "minItems": 1,
          "maxItems": 8
        }
      },
      "required": [
        "items"
      ],
      "additionalProperties": false,
      "description": "仅历史读取/旧测试输入：0.1.32 的 ToolDelivery；新写入不使用此形状。"
    },
    "LegacyCreationBinding": {
      "type": "object",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "stage": {
          "$ref": "#/$defs/WorkStage"
        },
        "source": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        },
        "proposalRef": {
          "anyOf": [
            {
              "$ref": "#/$defs/ProposalRef"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "workId",
        "stage",
        "source",
        "proposalRef"
      ],
      "additionalProperties": false
    },
    "CreationPurpose": {
      "type": "string",
      "enum": [
        "draft",
        "preview",
        "production"
      ],
      "description": "draft 为初始有范围样张，preview 为明确请求的局部试做，production 为正式范围；许可不因本字段自动成立。"
    },
    "ReviewRole": {
      "type": "string",
      "enum": [
        "content",
        "plan",
        "character",
        "scene",
        "storyboard",
        "voice",
        "music",
        "clip",
        "video",
        "other",
        "subtitle"
      ]
    },
    "ReviewInput": {
      "type": "object",
      "description": "本次必要且已获真实用户认可的准确版本；不把工程文件、选材或 preview 请求许可伪装成认可。",
      "properties": {
        "groupId": {
          "$ref": "#/$defs/Id"
        },
        "itemId": {
          "$ref": "#/$defs/Id"
        },
        "source": {
          "$ref": "#/$defs/ContentSource"
        },
        "confirmationId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "groupId",
        "itemId",
        "source",
        "confirmationId"
      ],
      "additionalProperties": false
    },
    "ReviewInputInput": {
      "type": "object",
      "description": "本次必要且已获真实用户认可的准确版本；不把工程文件、选材或 preview 请求许可伪装成认可。",
      "properties": {
        "groupId": {
          "$ref": "#/$defs/Id"
        },
        "itemId": {
          "$ref": "#/$defs/Id"
        },
        "source": {
          "$ref": "#/$defs/ContentSourceInput"
        },
        "confirmationId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "groupId",
        "itemId",
        "source",
        "confirmationId"
      ],
      "additionalProperties": false
    },
    "ReviewItem": {
      "type": "object",
      "description": "required 当前稿与 approved 是否相同决定是否还需认可。draft=null 可表示同次受理已分配但尚未产出的目标；不造空媒体。finalizedSource 是只读投影：来自确认表中该项最近一条 finalize_video 记录的真实来源；非视频事项恒为 null，已认可不等于已定稿。",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "role": {
          "$ref": "#/$defs/ReviewRole"
        },
        "required": {
          "type": "boolean"
        },
        "draft": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        },
        "approved": {
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        },
        "finalizedSource": {
          "description": "只读投影，服务端由 work_review_confirmations 中该事项最近的 finalize_video 记录导出；客户端不得提交。",
          "anyOf": [
            {
              "$ref": "#/$defs/ContentSource"
            },
            {
              "type": "null"
            }
          ]
        },
        "confirmationId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "approvedAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "id",
        "label",
        "role",
        "required",
        "draft",
        "approved",
        "finalizedSource",
        "confirmationId",
        "approvedAt"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "approved": {
                "type": "null"
              }
            },
            "required": [
              "approved"
            ]
          },
          "then": {
            "properties": {
              "confirmationId": {
                "type": "null"
              },
              "approvedAt": {
                "type": "null"
              }
            }
          },
          "else": {
            "properties": {
              "confirmationId": {
                "$ref": "#/$defs/Id"
              },
              "approvedAt": {
                "$ref": "#/$defs/Time"
              }
            }
          }
        }
      ]
    },
    "ReviewGroup": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewItem"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "nextIntent": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 2000
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "id",
        "title",
        "revision",
        "items",
        "nextIntent"
      ],
      "additionalProperties": false
    },
    "WorkReviewConfirmation": {
      "type": "object",
      "description": "单项或整组准确版本的真实用户认可。没有组版本锁；只认可不排请求，approve_and_continue 按钮仅排一次，finalize_video 只定稿准确最终视频。来源消息/身份由宿主注入。",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "groupId": {
          "$ref": "#/$defs/Id"
        },
        "items": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "itemId": {
                "$ref": "#/$defs/Id"
              },
              "source": {
                "$ref": "#/$defs/ContentSourceInput"
              }
            },
            "required": [
              "itemId",
              "source"
            ],
            "additionalProperties": false
          },
          "minItems": 1,
          "maxItems": 64
        },
        "action": {
          "type": "string",
          "enum": [
            "approve",
            "approve_and_continue",
            "finalize_video"
          ]
        }
      },
      "required": [
        "workId",
        "groupId",
        "items",
        "action"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "action": {
                "type": "string",
                "const": "finalize_video"
              }
            },
            "required": [
              "action"
            ]
          },
          "then": {
            "properties": {
              "items": {
                "type": "array",
                "maxItems": 1,
                "items": {
                  "type": "object",
                  "properties": {
                    "source": {
                      "type": "object",
                      "properties": {
                        "kind": {
                          "type": "string",
                          "const": "artifact_revision"
                        }
                      },
                      "required": [
                        "kind"
                      ]
                    }
                  },
                  "required": [
                    "source"
                  ]
                }
              }
            }
          }
        }
      ]
    },
    "StandaloneArtifactConfirmation": {
      "type": "object",
      "description": "仅认可已交付且不属于 work 的独立 script 准确修订；不创建 work、提案或运行。来源消息/身份由宿主注入。",
      "properties": {
        "kind": {
          "type": "string",
          "const": "standalone_artifact"
        },
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "action": {
          "type": "string",
          "const": "approve"
        }
      },
      "required": [
        "kind",
        "artifactId",
        "revisionId",
        "action"
      ],
      "additionalProperties": false
    },
    "AdoptPreviewConfirmation": {
      "type": "object",
      "description": "明确将当前已交付的准确预览同字节采用为本 work 成片并一次定稿；宿主在同一事务核对必要认可与来源，不重生成、不改原预览。",
      "properties": {
        "kind": {
          "type": "string",
          "const": "adopt_preview"
        },
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "groupId": {
          "$ref": "#/$defs/Id"
        },
        "itemId": {
          "$ref": "#/$defs/Id"
        },
        "source": {
          "$ref": "#/$defs/RevisionRef"
        },
        "action": {
          "type": "string",
          "const": "finalize_video"
        }
      },
      "required": [
        "kind",
        "workId",
        "groupId",
        "itemId",
        "source",
        "action"
      ],
      "additionalProperties": false
    },
    "ReviewConfirmation": {
      "description": "旧 work 认可形状不变；独立稿认可和预览采用由 kind 明确区分，三个分支互斥。来源消息/身份由宿主注入。",
      "oneOf": [
        {
          "$ref": "#/$defs/WorkReviewConfirmation"
        },
        {
          "$ref": "#/$defs/StandaloneArtifactConfirmation"
        },
        {
          "$ref": "#/$defs/AdoptPreviewConfirmation"
        }
      ]
    },
    "ToolConfirmReview": {
      "description": "confirm_review 只处理当前真实用户的准确认可或预览定稿，不额外排队；来源由当前请求注入。",
      "oneOf": [
        {
          "$ref": "#/$defs/WorkReviewConfirmation"
        },
        {
          "$ref": "#/$defs/StandaloneArtifactConfirmation"
        },
        {
          "$ref": "#/$defs/AdoptPreviewConfirmation"
        }
      ]
    },
    "CreationBinding": {
      "type": "object",
      "description": "由服务端解析的不可变直接绑定。inputSources 是实际执行来源，reviewInputs 仅是本次必要认可依据；不从最新 head 反推历史。",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "groupId": {
          "$ref": "#/$defs/Id"
        },
        "itemId": {
          "$ref": "#/$defs/Id"
        },
        "inputSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ContentSource"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "reviewInputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "purpose": {
          "$ref": "#/$defs/CreationPurpose"
        },
        "projectRevision": {
          "$ref": "#/$defs/RevisionRef"
        },
        "projectRevisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 64,
          "description": "本产物来源链上的全部封存工程修订：本操作自己的工程在前，沿 operation_output 继承输入产物的工程，按 revisionId 去重。projectRevision 仍只表示本操作自己执行的工程。"
        },
        "runId": {
          "$ref": "#/$defs/Id"
        },
        "adoptedFrom": {
          "$ref": "#/$defs/RevisionRef",
          "readOnly": true,
          "description": "只读：同字节采用时由宿主保存的准确原预览修订；沿原 run 和冻结来源追溯，不创建运行或重采最新工程。"
        }
      },
      "required": [
        "workId",
        "groupId",
        "itemId",
        "inputSources",
        "reviewInputs",
        "purpose"
      ],
      "additionalProperties": false
    },
    "RelativeProjectPath": {
      "type": "string",
      "minLength": 1,
      "maxLength": 512,
      "pattern": "^(?!/)(?!.*\\\\)(?!.*(?:^|/)\\.\\.?(?:/|$))(?!.*//)(?!.*\\/$)(?![A-Za-z]:)[^\\u0000-\\u001f]+$",
      "description": "工程内规范相对路径；禁止绝对路径、盘符、反斜线、空目录段及 ./../ 段。宿主发布边界另核对真实文件与符号链接归属。"
    },
    "ProjectEntrypoint": {
      "type": "object",
      "description": "保存解释器/命令及清单内入口参数；服务端只在固定隔离环境执行，不接受宿主路径或任意挂载。",
      "properties": {
        "argv": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 512
          },
          "minItems": 1,
          "maxItems": 32
        }
      },
      "required": [
        "argv"
      ],
      "additionalProperties": false
    },
    "ProjectFile": {
      "type": "object",
      "properties": {
        "relativePath": {
          "$ref": "#/$defs/RelativeProjectPath"
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        },
        "purpose": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 0
        },
        "mimeType": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        }
      },
      "required": [
        "relativePath",
        "blobId",
        "digest",
        "purpose"
      ],
      "additionalProperties": false
    },
    "CreativeProjectContent": {
      "type": "object",
      "description": "运行前已持久封存的源码、模板、字体、时间线及素材引用。runtimeImage 为宿主允许的固定镜像标识；锁文件/时间线/入口须属于此清单，定稿引用旧快照而非重采工作目录。",
      "properties": {
        "format": {
          "type": "string",
          "const": "project"
        },
        "files": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ProjectFile"
          },
          "minItems": 1,
          "maxItems": 512
        },
        "entrypoint": {
          "$ref": "#/$defs/ProjectEntrypoint"
        },
        "runtimeImage": {
          "type": "string",
          "minLength": 1,
          "maxLength": 512
        },
        "dependencyLocks": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RelativeProjectPath"
          },
          "minItems": 0,
          "maxItems": 32
        },
        "timelineFiles": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RelativeProjectPath"
          },
          "minItems": 0,
          "maxItems": 32
        },
        "sourceRevisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 64
        }
      },
      "required": [
        "format",
        "files",
        "entrypoint",
        "runtimeImage",
        "dependencyLocks",
        "timelineFiles",
        "sourceRevisions"
      ],
      "additionalProperties": false
    },
    "ReviewGroupTarget": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "mode": {
              "type": "string",
              "const": "existing"
            },
            "groupId": {
              "$ref": "#/$defs/Id"
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "nextIntent": {
              "anyOf": [
                {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 2000
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "required": [
            "mode",
            "groupId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "mode": {
              "type": "string",
              "const": "create"
            },
            "key": {
              "$ref": "#/$defs/Id"
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "nextIntent": {
              "anyOf": [
                {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 2000
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "required": [
            "mode",
            "key",
            "title",
            "nextIntent"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ReviewItemTarget": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "mode": {
              "type": "string",
              "const": "existing"
            },
            "itemId": {
              "$ref": "#/$defs/Id"
            },
            "label": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "role": {
              "$ref": "#/$defs/ReviewRole"
            },
            "required": {
              "type": "boolean"
            }
          },
          "required": [
            "mode",
            "itemId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "mode": {
              "type": "string",
              "const": "create"
            },
            "key": {
              "$ref": "#/$defs/Id"
            },
            "label": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            "role": {
              "$ref": "#/$defs/ReviewRole"
            },
            "required": {
              "type": "boolean"
            }
          },
          "required": [
            "mode",
            "key",
            "label",
            "role",
            "required"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ReviewTarget": {
      "type": "object",
      "description": "已有目标传准确身份；新组/项在同次交付或受理中声明并分配。key 仅本次调用内用于去重分配，返回稳定 id；不创建占位媒体。",
      "properties": {
        "group": {
          "$ref": "#/$defs/ReviewGroupTarget"
        },
        "item": {
          "$ref": "#/$defs/ReviewItemTarget"
        }
      },
      "required": [
        "group",
        "item"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "group": {
                "type": "object",
                "properties": {
                  "mode": {
                    "type": "string",
                    "const": "create"
                  }
                },
                "required": [
                  "mode"
                ]
              }
            },
            "required": [
              "group"
            ]
          },
          "then": {
            "properties": {
              "item": {
                "type": "object",
                "properties": {
                  "mode": {
                    "type": "string",
                    "const": "create"
                  }
                },
                "required": [
                  "mode"
                ]
              }
            }
          }
        }
      ]
    },
    "FrozenReviewTarget": {
      "type": "object",
      "properties": {
        "groupId": {
          "$ref": "#/$defs/Id"
        },
        "itemId": {
          "$ref": "#/$defs/Id"
        },
        "baseRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "groupId",
        "itemId",
        "baseRevisionId"
      ],
      "additionalProperties": false
    },
    "ReviewDeliveryItem": {
      "type": "object",
      "properties": {
        "item": {
          "$ref": "#/$defs/ReviewItemTarget"
        },
        "itemIndex": {
          "type": "integer",
          "minimum": 0,
          "maximum": 7
        },
        "inputSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ContentSourceInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "reviewInputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewInputInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "outputTarget": {
          "anyOf": [
            {
              "$ref": "#/$defs/ReviewTarget"
            },
            {
              "type": "null"
            }
          ]
        },
        "purpose": {
          "$ref": "#/$defs/CreationPurpose"
        },
        "projectRevision": {
          "$ref": "#/$defs/RevisionRef"
        }
      },
      "required": [
        "item",
        "itemIndex",
        "inputSources",
        "reviewInputs",
        "purpose"
      ],
      "additionalProperties": false
    },
    "ReviewGroupDelivery": {
      "type": "object",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "group": {
          "$ref": "#/$defs/ReviewGroupTarget"
        },
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewDeliveryItem"
          },
          "minItems": 1,
          "maxItems": 8
        }
      },
      "required": [
        "workId",
        "group",
        "items"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "group": {
                "type": "object",
                "properties": {
                  "mode": {
                    "type": "string",
                    "const": "create"
                  }
                },
                "required": [
                  "mode"
                ]
              }
            },
            "required": [
              "group"
            ]
          },
          "then": {
            "properties": {
              "items": {
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "item": {
                      "type": "object",
                      "properties": {
                        "mode": {
                          "type": "string",
                          "const": "create"
                        }
                      },
                      "required": [
                        "mode"
                      ]
                    }
                  },
                  "required": [
                    "item"
                  ]
                }
              }
            }
          }
        }
      ]
    },
    "LocalOutputSource": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "run_output"
            },
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "runId",
            "operationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "artifact_revision"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "artifactId",
            "revisionId"
          ],
          "additionalProperties": false
        }
      ]
    },
    "LocalOutputInput": {
      "type": "object",
      "description": "仅引用已登记且已落盘的真实执行输出或可信免费工具结果修订；目标由同次 reviewGroups 绑定，修改基准由 DeliveryItem.baseRevisionId 指定。禁止裸工作区路径补推来源。",
      "properties": {
        "format": {
          "type": "string",
          "const": "local_output"
        },
        "source": {
          "$ref": "#/$defs/LocalOutputSource"
        }
      },
      "required": [
        "format",
        "source"
      ],
      "additionalProperties": false
    },
    "ToolPublishProject": {
      "type": "object",
      "description": "封存当前任务工程选定文件，宿主注入固定 runtimeImage；只发布 project 修订，不认可、不执行、不默认逐文件交付。",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "files": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RelativeProjectPath"
          },
          "minItems": 1,
          "maxItems": 512
        },
        "entrypoint": {
          "$ref": "#/$defs/ProjectEntrypoint"
        },
        "dependencyLocks": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RelativeProjectPath"
          },
          "minItems": 0,
          "maxItems": 32
        },
        "timelineFiles": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RelativeProjectPath"
          },
          "minItems": 0,
          "maxItems": 32
        },
        "sourceRevisions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "baseRevisionId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "workId",
        "title",
        "files",
        "entrypoint",
        "dependencyLocks",
        "timelineFiles",
        "sourceRevisions"
      ],
      "additionalProperties": false,
      "dependentRequired": {
        "artifactId": [
          "baseRevisionId"
        ],
        "baseRevisionId": [
          "artifactId"
        ]
      }
    },
    "CodeProjectParameters": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "assembly": {
              "type": "string",
              "const": "code_project"
            },
            "projectRevision": {
              "$ref": "#/$defs/RevisionRef"
            },
            "entrypoint": {
              "$ref": "#/$defs/ProjectEntrypoint"
            },
            "outputPath": {
              "$ref": "#/$defs/RelativeProjectPath"
            },
            "expectedMediaKind": {
              "type": "string",
              "const": "image"
            },
            "format": {
              "type": "string",
              "enum": [
                "png",
                "jpeg"
              ]
            },
            "width": {
              "type": "integer",
              "minimum": 1,
              "maximum": 8192
            },
            "height": {
              "type": "integer",
              "minimum": 1,
              "maximum": 8192
            }
          },
          "required": [
            "assembly",
            "projectRevision",
            "entrypoint",
            "outputPath",
            "expectedMediaKind",
            "format",
            "width",
            "height"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "assembly": {
              "type": "string",
              "const": "code_project"
            },
            "projectRevision": {
              "$ref": "#/$defs/RevisionRef"
            },
            "entrypoint": {
              "$ref": "#/$defs/ProjectEntrypoint"
            },
            "outputPath": {
              "$ref": "#/$defs/RelativeProjectPath"
            },
            "expectedMediaKind": {
              "type": "string",
              "const": "audio"
            },
            "format": {
              "type": "string",
              "enum": [
                "wav",
                "mp3"
              ]
            },
            "sampleRate": {
              "type": "integer",
              "minimum": 8000,
              "maximum": 192000
            },
            "channels": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2
            }
          },
          "required": [
            "assembly",
            "projectRevision",
            "entrypoint",
            "outputPath",
            "expectedMediaKind",
            "format",
            "sampleRate",
            "channels"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "assembly": {
              "type": "string",
              "const": "code_project"
            },
            "projectRevision": {
              "$ref": "#/$defs/RevisionRef"
            },
            "entrypoint": {
              "$ref": "#/$defs/ProjectEntrypoint"
            },
            "outputPath": {
              "$ref": "#/$defs/RelativeProjectPath"
            },
            "expectedMediaKind": {
              "type": "string",
              "const": "video"
            },
            "format": {
              "type": "string",
              "const": "mp4"
            },
            "width": {
              "type": "integer",
              "minimum": 1,
              "maximum": 8192
            },
            "height": {
              "type": "integer",
              "minimum": 1,
              "maximum": 8192
            },
            "fps": {
              "type": "integer",
              "minimum": 1,
              "maximum": 120
            }
          },
          "required": [
            "assembly",
            "projectRevision",
            "entrypoint",
            "outputPath",
            "expectedMediaKind",
            "format",
            "width",
            "height",
            "fps"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "assembly": {
              "type": "string",
              "const": "code_project"
            },
            "projectRevision": {
              "$ref": "#/$defs/RevisionRef"
            },
            "entrypoint": {
              "$ref": "#/$defs/ProjectEntrypoint"
            },
            "expectedMediaKind": {
              "type": "string",
              "const": "image_set"
            },
            "outputPaths": {
              "type": "array",
              "minItems": 1,
              "maxItems": 35,
              "items": {
                "$ref": "#/$defs/RelativeProjectPath"
              }
            },
            "format": {
              "type": "string",
              "enum": [
                "png",
                "jpeg"
              ]
            },
            "width": {
              "type": "integer",
              "minimum": 64,
              "maximum": 8192
            },
            "height": {
              "type": "integer",
              "minimum": 64,
              "maximum": 8192
            },
            "aspectRatio": {
              "$ref": "#/$defs/ImageAspectRatio"
            },
            "captions": {
              "type": "array",
              "maxItems": 35,
              "items": {
                "anyOf": [
                  {
                    "type": "string",
                    "maxLength": 300
                  },
                  {
                    "type": "null"
                  }
                ]
              }
            }
          },
          "required": [
            "assembly",
            "projectRevision",
            "expectedMediaKind",
            "outputPaths",
            "format",
            "width",
            "height"
          ],
          "additionalProperties": false
        }
      ],
      "description": "复用 kind=render；每个操作一个主要输出（image_set 可按序输出 1..35 张套图）。图片/套图/声音不接受 fps；代码、运行入口和输出路径均从冻结工程解析。"
    },
    "RequestSource": {
      "type": "object",
      "description": "从当前真实请求读取并注入，模型不能自报授权消息。",
      "properties": {
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "messageId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "requestId",
        "messageId"
      ],
      "additionalProperties": false
    },
    "PaidProductionSnapshot": {
      "oneOf": [
        {
          "$ref": "#/$defs/ProductionSpec"
        },
        {
          "$ref": "#/$defs/LegacyProductionSpec"
        }
      ],
      "description": "历史无 type 的快照只读解释为 paid_production，保持原 JSON 与 digest；新写必须为 ProductionSpec。"
    },
    "LocalRenderOperation": {
      "type": "object",
      "description": "仅本地执行，不含 quote/maxSpend/authorization/provider model；复用同一 Worker/操作状态/收据与取消。",
      "properties": {
        "operationId": {
          "$ref": "#/$defs/Id"
        },
        "outputSlot": {
          "$ref": "#/$defs/Id"
        },
        "inputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/InputRef"
          },
          "minItems": 0,
          "maxItems": 48
        },
        "kind": {
          "type": "string",
          "const": "render"
        },
        "model": {
          "type": "null"
        },
        "parameters": {
          "$ref": "#/$defs/RenderParameters"
        },
        "target": {
          "$ref": "#/$defs/FrozenReviewTarget"
        },
        "restoreSource": {
          "type": "object",
          "readOnly": true,
          "description": "仅宿主在恢复历史剪辑时冻结的原始运行和修订。target.baseRevisionId 仍指向本次覆盖的草稿。",
          "properties": {
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "runId",
            "revisionId"
          ],
          "additionalProperties": false
        },
        "musicSource": {
          "$ref": "#/$defs/MediaProvenance",
          "readOnly": true,
          "description": "只读：服务端从实际音乐输入解析并在 digest 前冻结的来源事实，与 OperationSpec.musicSource 同义；工具及 ProjectRenderRequestOperation 不接受提交。"
        }
      },
      "required": [
        "operationId",
        "outputSlot",
        "inputs",
        "kind",
        "model",
        "parameters",
        "target"
      ],
      "additionalProperties": false
    },
    "LocalCreationSpec": {
      "type": "object",
      "properties": {
        "type": {
          "type": "string",
          "const": "local_creation"
        },
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "requestSource": {
          "$ref": "#/$defs/RequestSource"
        },
        "scope": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "purpose": {
          "$ref": "#/$defs/CreationPurpose"
        },
        "inputSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ContentSource"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "reviewInputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LocalRenderOperation"
          },
          "minItems": 1,
          "maxItems": 24
        },
        "finalOutput": {
          "type": "object",
          "properties": {
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "outputSlot": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "operationId",
            "outputSlot"
          ],
          "additionalProperties": false
        },
        "autoQc": {
          "type": "boolean",
          "description": "全权委托本地成片或局改时显式开启交付复查。手动操作缺省或 false 不触发后台复查。"
        }
      },
      "required": [
        "type",
        "workId",
        "title",
        "requestSource",
        "scope",
        "purpose",
        "inputSources",
        "reviewInputs",
        "operations",
        "finalOutput"
      ],
      "additionalProperties": false
    },
    "ExecutionSnapshotSpec": {
      "oneOf": [
        {
          "$ref": "#/$defs/ProductionSpec"
        },
        {
          "$ref": "#/$defs/LocalCreationSpec"
        }
      ],
      "description": "新快照明确标记真实付费/本地来源。旧 JSON 由历史读取边界一次规范化，不能为本地运行伪造提案或财务。"
    },
    "StoredExecutionSnapshot": {
      "oneOf": [
        {
          "$ref": "#/$defs/ProductionSpec"
        },
        {
          "$ref": "#/$defs/LocalCreationSpec"
        },
        {
          "$ref": "#/$defs/LegacyProductionSpec"
        }
      ]
    },
    "ProjectRenderRequestOperation": {
      "type": "object",
      "properties": {
        "operationId": {
          "$ref": "#/$defs/Id"
        },
        "outputSlot": {
          "$ref": "#/$defs/Id"
        },
        "inputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/InputRef"
          },
          "minItems": 0,
          "maxItems": 48
        },
        "parameters": {
          "$ref": "#/$defs/RenderInputParameters"
        },
        "target": {
          "$ref": "#/$defs/ReviewTarget"
        },
        "baseRevisionId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "operationId",
        "outputSlot",
        "inputs",
        "parameters",
        "target"
      ],
      "additionalProperties": false
    },
    "ToolRenderProject": {
      "type": "object",
      "description": "当前明确制作请求的一次本地受理。接受现有 RenderParameters 的 code_project 及四种原生拼接；宿主核对 work/scope 和必要认可、注入请求来源、分配新目标、冻结实际输入/工程及操作，纯本地动作不准备费用卡。原生拼接输出 video，工程按声明输出 image/audio/video。",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "scope": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "purpose": {
          "$ref": "#/$defs/CreationPurpose"
        },
        "inputSources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ContentSourceInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "reviewInputs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ReviewInputInput"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "operations": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ProjectRenderRequestOperation"
          },
          "minItems": 1,
          "maxItems": 24
        },
        "autoQc": {
          "type": "boolean"
        }
      },
      "required": [
        "workId",
        "title",
        "scope",
        "purpose",
        "inputSources",
        "reviewInputs",
        "operations"
      ],
      "additionalProperties": false
    },
    "RunOrigin": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "proposal"
            },
            "proposalId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "proposalId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "local_request"
            },
            "requestId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "requestId"
          ],
          "additionalProperties": false
        }
      ]
    },
    "LocalCreationReceipt": {
      "type": "object",
      "properties": {
        "run": {
          "$ref": "#/$defs/Run"
        },
        "reviewTargets": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "operationId": {
                "$ref": "#/$defs/Id"
              },
              "groupId": {
                "$ref": "#/$defs/Id"
              },
              "itemId": {
                "$ref": "#/$defs/Id"
              }
            },
            "required": [
              "operationId",
              "groupId",
              "itemId"
            ],
            "additionalProperties": false
          },
          "minItems": 1,
          "maxItems": 24
        }
      },
      "required": [
        "run",
        "reviewTargets"
      ],
      "additionalProperties": false
    },
    "LibraryRunInputSource": {
      "type": "object",
      "description": "指向成片实际消费的准确冻结 operation.inputs 位置；inputIndex 为零起始索引，上限随现有每操作最多 48 个输入。blobId 必须匹配该位置；坐标不单独授予 blob 访问权。",
      "properties": {
        "kind": {
          "type": "string",
          "const": "run_input"
        },
        "runId": {
          "$ref": "#/$defs/Id"
        },
        "operationId": {
          "$ref": "#/$defs/Id"
        },
        "inputIndex": {
          "type": "integer",
          "minimum": 0,
          "maximum": 47
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "kind",
        "runId",
        "operationId",
        "inputIndex",
        "blobId"
      ],
      "additionalProperties": false
    },
    "LibrarySelectionSource": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "artifact_revision"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "artifactId",
            "revisionId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "project_file"
            },
            "project": {
              "$ref": "#/$defs/RevisionRef"
            },
            "relativePath": {
              "$ref": "#/$defs/RelativeProjectPath"
            }
          },
          "required": [
            "kind",
            "project",
            "relativePath"
          ],
          "additionalProperties": false
        },
        {
          "$ref": "#/$defs/LibraryRunInputSource"
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "finalized_video"
            }
          },
          "required": [
            "kind"
          ],
          "additionalProperties": false
        }
      ]
    },
    "LibrarySelection": {
      "description": "作品库持久选材：支持两类严格校验来源——(1) 既有的已定稿来源视频及其冻结留存素材/工程文件/run_input；(2) 作品库「素材」中的可用媒体资产精确坐标（artifact_revision / attempt_output / operation_output）。服务端发送时均重新核实归属、可用性与版本，不放松成片定稿校验；选择本身不启动 work/制作，跨账号或不存在返回 NOT_FOUND。",
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "sourceVideo": {
              "$ref": "#/$defs/RevisionRef"
            },
            "source": {
              "$ref": "#/$defs/LibrarySelectionSource"
            }
          },
          "required": [
            "sourceVideo",
            "source"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "library_asset"
            },
            "ref": {
              "$ref": "#/$defs/LibraryAssetRef"
            }
          },
          "required": [
            "kind",
            "ref"
          ],
          "additionalProperties": false
        }
      ]
    },
    "LibraryAssetMediaKind": {
      "type": "string",
      "enum": [
        "video",
        "audio",
        "image"
      ]
    },
    "LibraryAssetSourceCategory": {
      "type": "string",
      "enum": [
        "flow",
        "colab",
        "generated",
        "upload",
        "stock"
      ]
    },
    "LibraryAssetRef": {
      "description": "作品库「素材」单版本的不可变服务端坐标：修订引用、未单独发布草稿的尝试产出坐标，或旧记录的操作产出坐标。",
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "artifact_revision"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "artifactId",
            "revisionId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "attempt_output"
            },
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "attemptId": {
              "$ref": "#/$defs/Id"
            },
            "blobId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "runId",
            "operationId",
            "attemptId",
            "blobId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "const": "operation_output"
            },
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "operationId": {
              "$ref": "#/$defs/Id"
            },
            "blobId": {
              "$ref": "#/$defs/Id"
            }
          },
          "required": [
            "kind",
            "runId",
            "operationId",
            "blobId"
          ],
          "additionalProperties": false
        }
      ]
    },
    "LibraryAssetVersion": {
      "type": "object",
      "properties": {
        "ref": {
          "$ref": "#/$defs/LibraryAssetRef"
        },
        "versionLabel": {
          "type": "string",
          "minLength": 1,
          "maxLength": 60
        },
        "revisionNumber": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1
            },
            {
              "type": "null"
            }
          ]
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "mimeType": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 0
        },
        "durationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0
            },
            {
              "type": "null"
            }
          ]
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "previewBlobId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "firstFrameBlobId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "sourceNote": {
          "type": "string",
          "minLength": 1,
          "maxLength": 240
        },
        "providerId": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 64
            },
            {
              "type": "null"
            }
          ]
        },
        "modelId": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            },
            {
              "type": "null"
            }
          ]
        },
        "finalized": {
          "type": "boolean"
        },
        "adopted": {
          "type": "boolean"
        },
        "unreferencedAttempt": {
          "type": "boolean"
        },
        "isLocalTransitionDraft": {
          "type": "boolean",
          "description": "是否为纯本地 FFmpeg 混剪/局改过渡草稿（L2，默认素材主视图折叠）。"
        },
        "downloadFileName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 160,
          "description": "服务端生成的可读脱敏下载文件名（含标题、候选/版本号与真实扩展名）。"
        },
        "projectRevision": {
          "anyOf": [
            {
              "$ref": "#/$defs/RevisionRef"
            },
            {
              "type": "null"
            }
          ],
          "description": "关联的已封存代码工程修订（未定稿亦可直接导出 archive.zip）。"
        },
        "subtitleRevision": {
          "anyOf": [
            {
              "$ref": "#/$defs/RevisionRef"
            },
            {
              "type": "null"
            }
          ],
          "description": "关联的同步字幕修订或带字幕草稿修订（未定稿亦可直接导出 SRT/VTT）。"
        }
      },
      "required": [
        "ref",
        "versionLabel",
        "revisionNumber",
        "blobId",
        "mimeType",
        "sizeBytes",
        "durationMs",
        "createdAt",
        "sourceNote",
        "finalized",
        "adopted",
        "unreferencedAttempt"
      ],
      "additionalProperties": false
    },
    "LibraryAsset": {
      "type": "object",
      "description": "作品库「素材」单个逻辑媒体条目（按原产物或未发布操作聚合全部可用版本，仅含当前 owner 未过期清理且文件可读的媒体）。",
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1,
          "maxLength": 160
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "mediaKind": {
          "$ref": "#/$defs/LibraryAssetMediaKind"
        },
        "sourceCategory": {
          "$ref": "#/$defs/LibraryAssetSourceCategory"
        },
        "sourceLabel": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64
        },
        "sourceDetail": {
          "type": "string",
          "minLength": 1,
          "maxLength": 320
        },
        "conversationId": {
          "$ref": "#/$defs/Id"
        },
        "conversationTitle": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            {
              "type": "null"
            }
          ]
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "isLocalTransitionDraft": {
          "type": "boolean",
          "description": "整组资产是否均为纯本地 FFmpeg 剪辑过渡草稿（L2）；默认素材主视图折叠，开启 includeLocalDrafts 后展示。"
        },
        "latestVersion": {
          "$ref": "#/$defs/LibraryAssetVersion"
        },
        "versions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibraryAssetVersion"
          },
          "minItems": 1,
          "maxItems": 64
        },
        "provenance": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/MediaProvenance"
          },
          "minItems": 0,
          "maxItems": 32
        }
      },
      "required": [
        "id",
        "title",
        "mediaKind",
        "sourceCategory",
        "sourceLabel",
        "sourceDetail",
        "conversationId",
        "conversationTitle",
        "createdAt",
        "latestVersion",
        "versions",
        "provenance"
      ],
      "additionalProperties": false
    },
    "LibraryAssetPage": {
      "type": "object",
      "description": "作品库「素材」分页；按最新可用版本创建时间倒序、id 倒序稳定翻页，排除已清理或文件缺失的素材。",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibraryAsset"
          },
          "minItems": 0,
          "maxItems": 50
        },
        "localDraftCount": {
          "type": "integer",
          "minimum": 0,
          "description": "当前筛选条件下归属 L2 纯本地剪辑过渡草稿的条目数（用于默认折叠时提示一键展开数量）。"
        },
        "nextCursor": {
          "anyOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "items",
        "nextCursor"
      ],
      "additionalProperties": false
    },
    "ToolListLibraryAssets": {
      "type": "object",
      "description": "Pi 只读查询当前账号作品库「素材」可用元数据（支持按关键词、类型、来源与日期范围检索）。仅返回纯文本元数据，不返回像素或文件字节，也不产生隐藏引用或外发授权。",
      "properties": {
        "query": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "mediaKind": {
          "$ref": "#/$defs/LibraryAssetMediaKind"
        },
        "sourceCategory": {
          "$ref": "#/$defs/LibraryAssetSourceCategory"
        },
        "dateRange": {
          "type": "string",
          "enum": [
            "today",
            "yesterday",
            "last_7_days",
            "last_30_days",
            "all"
          ]
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 20
        }
      },
      "additionalProperties": false
    },
    "LibraryAssetMetadataVersion": {
      "type": "object",
      "properties": {
        "ref": {
          "$ref": "#/$defs/LibraryAssetRef"
        },
        "versionLabel": {
          "type": "string",
          "minLength": 1,
          "maxLength": 60
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "durationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0
            },
            {
              "type": "null"
            }
          ]
        },
        "mimeType": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "sourceNote": {
          "type": "string",
          "minLength": 1,
          "maxLength": 240
        },
        "finalized": {
          "type": "boolean"
        },
        "adopted": {
          "type": "boolean"
        },
        "unreferencedAttempt": {
          "type": "boolean"
        }
      },
      "required": [
        "ref",
        "versionLabel",
        "createdAt",
        "durationMs",
        "mimeType",
        "sourceNote",
        "finalized",
        "adopted",
        "unreferencedAttempt"
      ],
      "additionalProperties": false
    },
    "LibraryAssetMetadataItem": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1,
          "maxLength": 160
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "mediaKind": {
          "$ref": "#/$defs/LibraryAssetMediaKind"
        },
        "sourceCategory": {
          "$ref": "#/$defs/LibraryAssetSourceCategory"
        },
        "sourceLabel": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64
        },
        "sourceDetail": {
          "type": "string",
          "minLength": 1,
          "maxLength": 320
        },
        "conversationId": {
          "$ref": "#/$defs/Id"
        },
        "conversationTitle": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            {
              "type": "null"
            }
          ]
        },
        "inCurrentConversation": {
          "type": "boolean"
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        },
        "versionCount": {
          "type": "integer",
          "minimum": 1
        },
        "latestVersion": {
          "$ref": "#/$defs/LibraryAssetMetadataVersion"
        },
        "versions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibraryAssetMetadataVersion"
          },
          "minItems": 1,
          "maxItems": 20
        }
      },
      "required": [
        "id",
        "title",
        "mediaKind",
        "sourceCategory",
        "sourceLabel",
        "sourceDetail",
        "conversationId",
        "conversationTitle",
        "inCurrentConversation",
        "createdAt",
        "versionCount",
        "latestVersion",
        "versions"
      ],
      "additionalProperties": false
    },
    "LibraryAssetSearchResult": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/LibraryAssetMetadataItem"
          },
          "minItems": 0,
          "maxItems": 20
        },
        "totalMatched": {
          "type": "integer",
          "minimum": 0
        },
        "appliedDateWindow": {
          "anyOf": [
            {
              "type": "object",
              "properties": {
                "from": {
                  "$ref": "#/$defs/Time"
                },
                "to": {
                  "$ref": "#/$defs/Time"
                }
              },
              "required": [
                "from",
                "to"
              ],
              "additionalProperties": false
            },
            {
              "type": "null"
            }
          ]
        },
        "reuseNote": {
          "type": "string",
          "minLength": 1,
          "maxLength": 400
        }
      },
      "required": [
        "items",
        "totalMatched",
        "appliedDateWindow",
        "reuseNote"
      ],
      "additionalProperties": false
    },
    "LibraryMaterial": {
      "type": "object",
      "properties": {
        "source": {
          "oneOf": [
            {
              "$ref": "#/$defs/RevisionRef"
            },
            {
              "$ref": "#/$defs/LibraryRunInputSource"
            }
          ],
          "description": "旧素材保持无 kind 的 RevisionRef；原始媒体输入使用 run_input 准确坐标。选择时旧来源转 artifact_revision，新来源原样传入，sourceVideo 仍必填。"
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "kind": {
          "type": "string",
          "enum": [
            "image",
            "audio",
            "video",
            "script",
            "prompt",
            "analysis",
            "project"
          ],
          "description": "留存清单里的素材类别；修订沿 artifact 类别，run_input 按实际媒体类型。文本类素材没有媒体来源记录，provenance 为空。"
        },
        "provenance": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/MediaProvenance"
          },
          "minItems": 0,
          "maxItems": 64
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0
        }
      },
      "required": [
        "source",
        "label",
        "kind",
        "provenance"
      ],
      "additionalProperties": false
    },
    "AcceptanceBlocker": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "code": {
              "type": "string",
              "const": "INPUT_APPROVAL_REQUIRED"
            },
            "message": {
              "type": "string",
              "minLength": 1,
              "maxLength": 1200
            },
            "action": {
              "type": "string",
              "const": "review_inputs"
            }
          },
          "required": [
            "code",
            "message",
            "action"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "code": {
              "type": "string",
              "const": "INPUT_CHANGED"
            },
            "message": {
              "type": "string",
              "minLength": 1,
              "maxLength": 1200
            },
            "action": {
              "type": "string",
              "const": "prepare_again"
            }
          },
          "required": [
            "code",
            "message",
            "action"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "code": {
              "type": "string",
              "const": "CAPABILITY_UNAVAILABLE"
            },
            "message": {
              "type": "string",
              "minLength": 1,
              "maxLength": 1200
            },
            "action": {
              "type": "string",
              "const": "configure_capability"
            }
          },
          "required": [
            "code",
            "message",
            "action"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "code": {
              "type": "string",
              "const": "MODEL_SELECTION_REQUIRED"
            },
            "message": {
              "type": "string",
              "minLength": 1,
              "maxLength": 1200
            },
            "action": {
              "type": "string",
              "const": "select_model"
            }
          },
          "required": [
            "code",
            "message",
            "action"
          ],
          "additionalProperties": false
        }
      ],
      "description": "由同一受理前置条件即时推导的只读说明，不是另存状态机。仅 state=ready 且 blocker=null 可确认制作。过期/受理/撤销继续沿原 state 解释。"
    },
    "LibraryProjectFile": {
      "type": "object",
      "properties": {
        "project": {
          "$ref": "#/$defs/RevisionRef",
          "description": "该文件所属的封存工程修订；多工程合成时同名 relativePath 以此区分来源，不能指向另一个工程。"
        },
        "relativePath": {
          "$ref": "#/$defs/RelativeProjectPath"
        },
        "mimeType": {
          "type": "string",
          "minLength": 3,
          "maxLength": 100,
          "description": "封存工程清单里该文件的登记 MIME；客户端据此区分媒体与文本文件。"
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 0
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "project",
        "relativePath",
        "mimeType",
        "blobId",
        "sizeBytes"
      ],
      "additionalProperties": false
    },
    "RequestProgress": {
      "type": "object",
      "description": "真实回合步骤的暂态投影，不包含模型思考、工具参数或原始结果；不推进业务事件游标。",
      "properties": {
        "requestId": {
          "$ref": "#/$defs/Id"
        },
        "sequence": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "phase": {
          "type": "string",
          "enum": [
            "thinking",
            "tool_running",
            "tool_completed",
            "tool_failed"
          ]
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        },
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "steps": {
          "type": "array",
          "maxItems": 8,
          "items": {
            "$ref": "#/$defs/RequestProgressStep"
          }
        }
      },
      "required": [
        "requestId",
        "sequence",
        "phase",
        "label",
        "updatedAt"
      ],
      "additionalProperties": false
    },
    "RequestProgressStep": {
      "type": "object",
      "description": "本回合最近真实工具步骤；执行身份只用于关联开始和结束，不包含参数或结果。",
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "state": {
          "enum": [
            "running",
            "completed",
            "failed"
          ]
        },
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        }
      },
      "required": [
        "id",
        "label",
        "state",
        "updatedAt"
      ],
      "additionalProperties": false
    },
    "ReviewApprovalHistoryItem": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "confirmationId": {
          "$ref": "#/$defs/Id"
        },
        "source": {
          "$ref": "#/$defs/ContentSource"
        },
        "action": {
          "type": "string",
          "enum": [
            "approve",
            "approve_and_continue",
            "finalize_video"
          ]
        },
        "approvedAt": {
          "$ref": "#/$defs/Time"
        },
        "revisionNumber": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 1,
          "description": "准确产物修订的版本号；消息原文为 null。历史列表不需要预读修订正文。"
        }
      },
      "required": [
        "confirmationId",
        "source",
        "action",
        "approvedAt",
        "revisionNumber"
      ]
    },
    "ReviewApprovalHistoryPage": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "items": {
          "type": "array",
          "maxItems": 20,
          "items": {
            "$ref": "#/$defs/ReviewApprovalHistoryItem"
          }
        },
        "nextCursor": {
          "oneOf": [
            {
              "$ref": "#/$defs/Cursor"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "items",
        "nextCursor"
      ]
    },
    "RequestExecution": {
      "type": "object",
      "description": "保存在原始用户请求消息上的有界执行记录。包含真实阶段、最近八项工具动作和可知的完成原因。没有原始命令、参数、输出或模型思考。完成、失败、停止后保留。",
      "properties": {
        "startedAt": {
          "$ref": "#/$defs/Time"
        },
        "endedAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        },
        "completionReason": {
          "description": "新完成回合的确定原因。finished 表示自然完成，timeout 表示达到回合时限，tool_limit 表示达到工具调用上限。已完成的历史记录缺省时原因未知。失败和停止仍按消息状态判断。",
          "enum": [
            "finished",
            "timeout",
            "tool_limit"
          ]
        },
        "progress": {
          "$ref": "#/$defs/RequestProgress"
        },
        "mediaOutboundPolicy": {
          "$ref": "#/$defs/MediaOutboundPolicy"
        }
      },
      "required": [
        "startedAt",
        "endedAt",
        "progress"
      ],
      "additionalProperties": false
    },
    "BlobDownloadFlag": {
      "type": "string",
      "const": "1",
      "description": "下载可播放媒体。工程文件始终使用 attachment。"
    },
    "StorageUsage": {
      "type": "object",
      "properties": {
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "finalBytes": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "draftBytes": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "reclaimableBytes": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "revision",
        "finalBytes",
        "draftBytes",
        "reclaimableBytes"
      ],
      "additionalProperties": false,
      "description": "当前用户可见媒体按内容摘要去重。finalBytes 与 draftBytes 互斥。reclaimableBytes 为草稿中本轮可释放的物理字节。revision 是显式清理命令版本。"
    },
    "CleanupStorage": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "commandId",
        "expectedRevision"
      ],
      "additionalProperties": false
    },
    "StorageCleanupReceipt": {
      "type": "object",
      "properties": {
        "usage": {
          "$ref": "#/$defs/StorageUsage"
        },
        "freedBytes": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "freedFiles": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        }
      },
      "required": [
        "usage",
        "freedBytes",
        "freedFiles"
      ],
      "additionalProperties": false
    },
    "FrameHealth": {
      "type": "object",
      "properties": {
        "status": {
          "enum": [
            "ok",
            "degraded"
          ]
        },
        "product": {
          "const": "frame"
        },
        "runtime": {
          "const": "pi"
        },
        "liveness": {
          "const": "ok"
        },
        "readiness": {
          "type": "object",
          "properties": {
            "database": {
              "enum": [
                "ready",
                "busy",
                "unavailable"
              ]
            },
            "creativeRunner": {
              "enum": [
                "ready",
                "unavailable",
                "not_configured"
              ]
            }
          },
          "required": [
            "database",
            "creativeRunner"
          ],
          "additionalProperties": false
        },
        "release": {
          "type": "string"
        }
      },
      "required": [
        "status",
        "product",
        "runtime",
        "liveness",
        "readiness"
      ],
      "additionalProperties": false
    },
    "ProviderConnectionProbe": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "checkedAt"
      ],
      "properties": {
        "checkedAt": {
          "type": "string",
          "format": "date-time"
        }
      },
      "description": "主动检查已保存连接时供应商目录成功响应的时间。此操作不生成内容、不修改配置。"
    },
    "RenderFitMode": {
      "type": "string",
      "enum": [
        "contain_pad",
        "cover_crop",
        "blur_backdrop"
      ]
    },
    "StillMotion": {
      "type": "string",
      "enum": [
        "none",
        "zoom_in",
        "zoom_out",
        "pan"
      ]
    },
    "RenderDimension": {
      "type": "integer",
      "minimum": 360,
      "maximum": 2160,
      "multipleOf": 2
    },
    "RenderFrameRate": {
      "type": "integer",
      "enum": [
        24,
        25,
        30,
        60
      ]
    },
    "RenderInputParameters": {
      "description": "可省略成对画幅，读取视觉素材主画幅。可省略帧率，沿用 24fps。冻结操作必含宽、高与帧率。",
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "format": {
              "const": "mp4",
              "type": "string"
            },
            "width": {
              "$ref": "#/$defs/RenderDimension"
            },
            "height": {
              "$ref": "#/$defs/RenderDimension"
            },
            "fps": {
              "$ref": "#/$defs/RenderFrameRate"
            },
            "assembly": {
              "const": "ordered_concat",
              "type": "string"
            },
            "audioMode": {
              "$ref": "#/$defs/OrderedConcatAudioMode"
            },
            "segmentIds": {
              "$ref": "#/$defs/OrderedConcatSegmentIds"
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "visualStyles": {
              "$ref": "#/$defs/OrderedConcatVisualStyles"
            }
          },
          "required": [
            "format",
            "assembly"
          ],
          "dependentRequired": {
            "width": [
              "height"
            ],
            "height": [
              "width"
            ]
          },
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "format": {
              "const": "mp4",
              "type": "string"
            },
            "width": {
              "$ref": "#/$defs/RenderDimension"
            },
            "height": {
              "$ref": "#/$defs/RenderDimension"
            },
            "fps": {
              "$ref": "#/$defs/RenderFrameRate"
            },
            "assembly": {
              "const": "narrated_concat",
              "type": "string"
            },
            "videoInputSlots": {
              "$ref": "#/$defs/NarratedConcatVideoInputSlots"
            },
            "narrationInputSlot": {
              "$ref": "#/$defs/NarratedConcatNarrationInputSlot"
            },
            "durationPolicy": {
              "const": "preserve_all",
              "type": "string"
            },
            "segmentIds": {
              "$ref": "#/$defs/NarratedConcatSegmentIds"
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "visualStyles": {
              "$ref": "#/$defs/OrderedConcatVisualStyles"
            }
          },
          "required": [
            "format",
            "assembly",
            "videoInputSlots",
            "narrationInputSlot",
            "durationPolicy"
          ],
          "dependentRequired": {
            "width": [
              "height"
            ],
            "height": [
              "width"
            ]
          },
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "format": {
              "const": "mp4",
              "type": "string"
            },
            "width": {
              "$ref": "#/$defs/RenderDimension"
            },
            "height": {
              "$ref": "#/$defs/RenderDimension"
            },
            "fps": {
              "$ref": "#/$defs/RenderFrameRate"
            },
            "assembly": {
              "const": "timed_narrated_concat",
              "type": "string"
            },
            "segments": {
              "$ref": "#/$defs/TimedNarratedConcatSegments"
            },
            "narrationInputSlot": {
              "$ref": "#/$defs/NarratedConcatNarrationInputSlot"
            },
            "segmentIds": {
              "$ref": "#/$defs/TimedNarratedConcatSegmentIds"
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "subtitles": {
              "$ref": "#/$defs/RenderSubtitles"
            }
          },
          "required": [
            "format",
            "assembly",
            "segments",
            "narrationInputSlot"
          ],
          "dependentRequired": {
            "width": [
              "height"
            ],
            "height": [
              "width"
            ]
          },
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "format": {
              "type": "string",
              "const": "mp4"
            },
            "width": {
              "$ref": "#/$defs/RenderDimension"
            },
            "height": {
              "$ref": "#/$defs/RenderDimension"
            },
            "fps": {
              "$ref": "#/$defs/RenderFrameRate"
            },
            "assembly": {
              "type": "string",
              "const": "mixed_concat"
            },
            "segments": {
              "$ref": "#/$defs/MixedConcatSegments"
            },
            "segmentIds": {
              "$ref": "#/$defs/MixedConcatSegmentIds"
            },
            "music": {
              "$ref": "#/$defs/MixedConcatMusic"
            },
            "narration": {
              "$ref": "#/$defs/MixedConcatNarration"
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "subtitles": {
              "$ref": "#/$defs/RenderSubtitles"
            },
            "audioMix": {
              "$ref": "#/$defs/MixedConcatAudioMix"
            },
            "dataCards": {
              "$ref": "#/$defs/MixedConcatDataCards"
            },
            "visualPatches": {
              "$ref": "#/$defs/MixedConcatVisualPatches"
            },
            "audioProtection": {
              "$ref": "#/$defs/MixedConcatAudioProtection"
            }
          },
          "required": [
            "format",
            "assembly",
            "segments",
            "segmentIds"
          ],
          "dependentRequired": {
            "width": [
              "height"
            ],
            "height": [
              "width"
            ]
          },
          "additionalProperties": false
        },
        {
          "$ref": "#/$defs/CodeProjectParameters"
        },
        {
          "$ref": "#/$defs/AudioPodcastParameters"
        }
      ]
    },
    "AudioPodcastSegment": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "inputSlot"
      ],
      "properties": {
        "inputSlot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 47
        },
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "durationMs": {
          "type": "integer",
          "minimum": 50,
          "maximum": 86400000
        },
        "pauseAfterMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 10000
        },
        "speaker": {
          "type": "string",
          "maxLength": 64
        },
        "chapterTitle": {
          "type": "string",
          "maxLength": 120
        }
      }
    },
    "AudioPodcastMusic": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "inputSlot"
      ],
      "properties": {
        "inputSlot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 47
        },
        "gain": {
          "type": "number",
          "minimum": 0,
          "maximum": 2
        },
        "fadeInMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 30000
        },
        "fadeOutMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 30000
        },
        "duckUnderSpeech": {
          "type": "boolean"
        }
      }
    },
    "AudioPodcastParameters": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "assembly",
        "segments"
      ],
      "properties": {
        "assembly": {
          "type": "string",
          "const": "audio_podcast"
        },
        "segments": {
          "type": "array",
          "minItems": 1,
          "maxItems": 48,
          "items": {
            "$ref": "#/$defs/AudioPodcastSegment"
          }
        },
        "music": {
          "$ref": "#/$defs/AudioPodcastMusic"
        },
        "targetLufs": {
          "type": "number",
          "minimum": -24,
          "maximum": -12
        },
        "sampleRate": {
          "type": "integer",
          "enum": [
            44100,
            48000
          ]
        },
        "bitrateKbps": {
          "type": "integer",
          "enum": [
            128,
            192,
            256
          ]
        },
        "format": {
          "type": "string",
          "enum": [
            "mp3",
            "wav"
          ]
        }
      }
    },
    "LegacyMixedConcatLipSync": {
      "oneOf": [
        {
          "type": "boolean"
        },
        {
          "type": "object",
          "properties": {
            "enabled": {
              "type": "boolean"
            },
            "speakerName": {
              "type": "string",
              "minLength": 1,
              "maxLength": 80
            },
            "identityReference": {
              "$ref": "#/$defs/RevisionRef"
            },
            "segmentIndices": {
              "type": "array",
              "items": {
                "type": "integer",
                "minimum": 0,
                "maximum": 23
              },
              "minItems": 1,
              "maxItems": 24,
              "uniqueItems": true
            }
          },
          "required": [
            "enabled"
          ],
          "additionalProperties": false
        }
      ],
      "description": "仅用于历史已落盘提案与快照只读兼容（RenderParameters）；所有写入入参契约（RenderInputParameters）与渲染入口均已移除本地后期改口型能力。"
    },
    "OrderedConcatAudioMode": {
      "type": "string",
      "enum": [
        "none",
        "preserve"
      ]
    },
    "OrderedConcatSegmentIds": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/Id"
      },
      "minItems": 1,
      "maxItems": 24,
      "uniqueItems": true,
      "description": "可选：与 inputs 的视觉顺序一一对应，每项指向本方案一个 section id；长度一致性与引用对应在准备提案边界核对一次后冻结。"
    },
    "OrderedConcatVisualStyles": {
      "type": "array",
      "minItems": 1,
      "maxItems": 24,
      "items": {
        "type": "object",
        "properties": {
          "inputSlot": {
            "type": "integer",
            "minimum": 0,
            "maximum": 23
          },
          "fitMode": {
            "$ref": "#/$defs/RenderFitMode"
          }
        },
        "required": [
          "inputSlot",
          "fitMode"
        ],
        "additionalProperties": false
      }
    },
    "NarratedConcatVideoInputSlots": {
      "type": "array",
      "minItems": 1,
      "maxItems": 23,
      "uniqueItems": true,
      "items": {
        "type": "integer",
        "minimum": 0,
        "maximum": 23
      }
    },
    "NarratedConcatNarrationInputSlot": {
      "type": "integer",
      "minimum": 0,
      "maximum": 23
    },
    "NarratedConcatSegmentIds": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/Id"
      },
      "minItems": 1,
      "maxItems": 24,
      "uniqueItems": true,
      "description": "可选：与 videoInputSlots 顺序一一对应，每项指向本方案一个 section id；长度一致性与引用对应在准备提案边界核对一次后冻结。"
    },
    "TimedNarratedConcatSegments": {
      "type": "array",
      "minItems": 1,
      "maxItems": 24,
      "items": {
        "oneOf": [
          {
            "type": "object",
            "properties": {
              "kind": {
                "const": "video",
                "type": "string"
              },
              "inputSlot": {
                "type": "integer",
                "minimum": 0,
                "maximum": 23
              },
              "startMs": {
                "type": "integer",
                "minimum": 0,
                "maximum": 86400000
              },
              "durationMs": {
                "type": "integer",
                "minimum": 1,
                "maximum": 120000
              },
              "fitMode": {
                "$ref": "#/$defs/RenderFitMode"
              }
            },
            "required": [
              "kind",
              "inputSlot",
              "startMs",
              "durationMs"
            ],
            "additionalProperties": false
          },
          {
            "type": "object",
            "properties": {
              "kind": {
                "const": "image",
                "type": "string"
              },
              "inputSlot": {
                "type": "integer",
                "minimum": 0,
                "maximum": 23
              },
              "durationMs": {
                "type": "integer",
                "minimum": 1,
                "maximum": 120000
              },
              "fitMode": {
                "$ref": "#/$defs/RenderFitMode"
              },
              "kenBurns": {
                "$ref": "#/$defs/StillMotion"
              }
            },
            "required": [
              "kind",
              "inputSlot",
              "durationMs"
            ],
            "additionalProperties": false
          }
        ]
      }
    },
    "TimedNarratedConcatSegmentIds": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/Id"
      },
      "minItems": 1,
      "maxItems": 24,
      "uniqueItems": true,
      "description": "可选：与 segments 顺序一一对应，每项指向本方案一个 section id；长度一致性与引用对应在准备提案边界核对一次后冻结。"
    },
    "MixedConcatSegmentIds": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/Id"
      },
      "minItems": 1,
      "maxItems": 36,
      "uniqueItems": true,
      "description": "与 mixed_concat segments 顺序一一对应，每项指向本方案一个 section id；长度一致性与引用对应在准备提案或本地渲染边界核对一次后冻结。"
    },
    "MixedConcatSegments": {
      "type": "array",
      "minItems": 1,
      "maxItems": 36,
      "items": {
        "oneOf": [
          {
            "type": "object",
            "properties": {
              "kind": {
                "const": "video",
                "type": "string"
              },
              "inputSlot": {
                "type": "integer",
                "minimum": 0,
                "maximum": 35
              },
              "startMs": {
                "type": "integer",
                "minimum": 0,
                "maximum": 86400000
              },
              "durationMs": {
                "type": "integer",
                "minimum": 1,
                "maximum": 1800000
              },
              "originalGain": {
                "type": "number",
                "minimum": 0,
                "maximum": 1
              },
              "fitMode": {
                "$ref": "#/$defs/RenderFitMode"
              },
              "pictureSource": {
                "type": "object",
                "properties": {
                  "inputSlot": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 35
                  },
                  "startMs": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 86400000
                  }
                },
                "required": [
                  "inputSlot",
                  "startMs"
                ],
                "additionalProperties": false,
                "description": "可选画面覆盖源：原 inputSlot/startMs 保持为音频与字幕基准，画面改取该视频槽对应区间（时长等于本段 durationMs）。"
              },
              "framing": {
                "$ref": "#/$defs/FramingPreset"
              },
              "timeAnchors": {
                "$ref": "#/$defs/VisualTimeAnchors"
              },
              "flipHorizontal": {
                "type": "boolean"
              }
            },
            "required": [
              "kind",
              "inputSlot",
              "startMs",
              "durationMs"
            ],
            "additionalProperties": false
          },
          {
            "type": "object",
            "properties": {
              "kind": {
                "const": "image",
                "type": "string"
              },
              "inputSlot": {
                "type": "integer",
                "minimum": 0,
                "maximum": 35
              },
              "durationMs": {
                "type": "integer",
                "minimum": 1,
                "maximum": 1800000
              },
              "fitMode": {
                "$ref": "#/$defs/RenderFitMode"
              },
              "kenBurns": {
                "$ref": "#/$defs/StillMotion"
              },
              "flipHorizontal": {
                "type": "boolean"
              }
            },
            "required": [
              "kind",
              "inputSlot",
              "durationMs"
            ],
            "additionalProperties": false
          }
        ]
      }
    },
    "MixedConcatMusic": {
      "type": "object",
      "properties": {
        "inputSlot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 35
        },
        "candidateId": {
          "$ref": "#/$defs/Id",
          "description": "外部素材候选：仅在音乐来自素材库已采用文件时给出。本地已登记音频（如冻结工程渲染的程序音乐）作为音乐输入时不带本字段，也不得伪造外部候选 ID；来源事实由所引用的音频对象自身携带。"
        },
        "sourceStartMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "sourceDurationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 86400000
        },
        "timelineStartMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        },
        "playDurationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        },
        "repeat": {
          "type": "boolean"
        },
        "gain": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "fadeInMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        },
        "fadeOutMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        },
        "duckUnderNarration": {
          "type": "boolean"
        },
        "windows": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "offsetMs": {
                "type": "integer",
                "minimum": 0,
                "maximum": 1799999
              },
              "durationMs": {
                "type": "integer",
                "minimum": 1,
                "maximum": 1800000
              },
              "timelineStartMs": {
                "type": "integer",
                "minimum": 0,
                "maximum": 1799999
              }
            },
            "required": [
              "offsetMs",
              "durationMs",
              "timelineStartMs"
            ],
            "additionalProperties": false
          },
          "minItems": 1,
          "maxItems": 24
        }
      },
      "required": [
        "inputSlot",
        "sourceStartMs",
        "sourceDurationMs",
        "timelineStartMs",
        "playDurationMs",
        "repeat",
        "gain",
        "fadeInMs",
        "fadeOutMs",
        "duckUnderNarration"
      ],
      "additionalProperties": false
    },
    "MixedConcatNarration": {
      "type": "object",
      "properties": {
        "inputSlot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 35
        },
        "timelineStartMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        },
        "gain": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        }
      },
      "required": [
        "inputSlot",
        "timelineStartMs",
        "gain"
      ],
      "additionalProperties": false
    },
    "MixedConcatAudioMix": {
      "type": "object",
      "description": "可选后期混音与节奏对白处理参数：受控人声清晰化、原声避让配乐、剪点去爆音微淡入淡出及受控响度归一。",
      "properties": {
        "preset": {
          "type": "string",
          "enum": [
            "balanced",
            "dialogue_first",
            "rhythm_punch",
            "cinematic"
          ]
        },
        "duckMusicUnderOriginal": {
          "type": "boolean"
        },
        "duckDepthDb": {
          "type": "number",
          "minimum": 2,
          "maximum": 18
        },
        "dialogueEnhance": {
          "type": "boolean"
        },
        "cutCrossfadeMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 200
        },
        "targetLufs": {
          "type": "number",
          "minimum": -24,
          "maximum": -12
        },
        "audioBitrateKbps": {
          "type": "integer",
          "enum": [
            192,
            256,
            320
          ]
        },
        "audioCodec": {
          "type": "string",
          "enum": [
            "aac",
            "alac"
          ]
        }
      },
      "additionalProperties": false
    },
    "TimedDataCard": {
      "type": "object",
      "description": "可选时间段数据字卡：在指定成片时间区间展示指标、结论或要点，自动避让字幕安全区，不遮挡字幕。",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1799999
        },
        "endMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 40
        },
        "value": {
          "type": "string",
          "minLength": 1,
          "maxLength": 40
        },
        "unit": {
          "type": "string",
          "minLength": 1,
          "maxLength": 24
        },
        "placement": {
          "type": "string",
          "enum": [
            "auto",
            "top_left",
            "top_right",
            "top_center",
            "upper_left",
            "upper_right",
            "bottom_left",
            "bottom_right"
          ]
        },
        "tone": {
          "type": "string",
          "enum": [
            "dark",
            "light",
            "accent"
          ]
        }
      },
      "required": [
        "id",
        "startMs",
        "endMs",
        "label",
        "value"
      ],
      "additionalProperties": false
    },
    "MixedConcatDataCards": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/TimedDataCard"
      },
      "minItems": 1,
      "maxItems": 24
    },
    "SubtitleLayout": {
      "type": "object",
      "description": "可选字幕安全区与排版布局；省略时沿用字幕轨默认预设。",
      "properties": {
        "position": {
          "type": "string",
          "enum": [
            "bottom",
            "lower_third",
            "center",
            "top"
          ]
        },
        "safeArea": {
          "type": "string",
          "enum": [
            "standard",
            "mobile_vertical",
            "cinema"
          ]
        },
        "maxLines": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3
        },
        "fontScale": {
          "type": "number",
          "minimum": 0.7,
          "maximum": 1.4
        },
        "backgroundBox": {
          "type": "boolean"
        }
      },
      "additionalProperties": false
    },
    "EditStandalonePictureReplacement": {
      "type": "object",
      "description": "按准确时间段（startMs+endMs，左闭右开）替换画面；默认 preserveOriginalAudio=true 保留原声、旁白、配乐与字幕。",
      "properties": {
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1799999
        },
        "endMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        },
        "source": {
          "$ref": "#/$defs/RevisionRef"
        },
        "sourceStartMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "preserveOriginalAudio": {
          "type": "boolean"
        },
        "replacementGain": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "fitMode": {
          "$ref": "#/$defs/RenderFitMode"
        },
        "framing": {
          "$ref": "#/$defs/FramingPreset"
        },
        "kenBurns": {
          "$ref": "#/$defs/StillMotion"
        },
        "timeAnchors": {
          "$ref": "#/$defs/VisualTimeAnchors"
        },
        "flipHorizontal": {
          "type": "boolean"
        }
      },
      "required": [
        "startMs",
        "endMs",
        "source"
      ],
      "additionalProperties": false
    },
    "EditPictureReplacement": {
      "description": "对已剪成片按唯一目标定位替换画面：三选一使用 shotIndex（1 起始）、segmentId 或 startMs+endMs；默认 preserveOriginalAudio=true 保留原声、旁白、配乐与字幕。",
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "shotIndex": {
              "type": "integer",
              "minimum": 1,
              "maximum": 24
            },
            "source": {
              "$ref": "#/$defs/RevisionRef"
            },
            "sourceStartMs": {
              "type": "integer",
              "minimum": 0,
              "maximum": 86400000
            },
            "preserveOriginalAudio": {
              "type": "boolean"
            },
            "replacementGain": {
              "type": "number",
              "minimum": 0,
              "maximum": 1
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "framing": {
              "$ref": "#/$defs/FramingPreset"
            },
            "kenBurns": {
              "$ref": "#/$defs/StillMotion"
            },
            "timeAnchors": {
              "$ref": "#/$defs/VisualTimeAnchors"
            },
            "flipHorizontal": {
              "type": "boolean"
            }
          },
          "required": [
            "shotIndex",
            "source"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "segmentId": {
              "$ref": "#/$defs/Id"
            },
            "source": {
              "$ref": "#/$defs/RevisionRef"
            },
            "sourceStartMs": {
              "type": "integer",
              "minimum": 0,
              "maximum": 86400000
            },
            "preserveOriginalAudio": {
              "type": "boolean"
            },
            "replacementGain": {
              "type": "number",
              "minimum": 0,
              "maximum": 1
            },
            "fitMode": {
              "$ref": "#/$defs/RenderFitMode"
            },
            "framing": {
              "$ref": "#/$defs/FramingPreset"
            },
            "kenBurns": {
              "$ref": "#/$defs/StillMotion"
            },
            "timeAnchors": {
              "$ref": "#/$defs/VisualTimeAnchors"
            },
            "flipHorizontal": {
              "type": "boolean"
            }
          },
          "required": [
            "segmentId",
            "source"
          ],
          "additionalProperties": false
        },
        {
          "$ref": "#/$defs/EditStandalonePictureReplacement"
        }
      ]
    },
    "EditMusicPatch": {
      "type": "object",
      "description": "换音乐或微调当前配乐：传 source 替换为本会话音频修订；省略 source 时微调原版已有配乐参数。",
      "properties": {
        "source": {
          "$ref": "#/$defs/RevisionRef"
        },
        "candidateId": {
          "$ref": "#/$defs/Id"
        },
        "sourceStartMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "sourceDurationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 86400000
        },
        "timelineStartMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        },
        "playDurationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        },
        "repeat": {
          "type": "boolean"
        },
        "gain": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "fadeInMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        },
        "fadeOutMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        },
        "duckUnderNarration": {
          "type": "boolean"
        }
      },
      "additionalProperties": false
    },
    "EditSegmentGain": {
      "type": "object",
      "description": "按镜号（shotIndex，1 起始）或 segmentId 调整单镜原声音量。",
      "properties": {
        "shotIndex": {
          "type": "integer",
          "minimum": 1,
          "maximum": 24
        },
        "segmentId": {
          "$ref": "#/$defs/Id"
        },
        "gain": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        }
      },
      "required": [
        "gain"
      ],
      "additionalProperties": false
    },
    "UploadMime": {
      "type": "string",
      "enum": [
        "video/mp4",
        "video/webm",
        "video/quicktime",
        "image/png",
        "image/jpeg",
        "image/webp",
        "audio/mpeg",
        "audio/wav",
        "audio/mp4"
      ]
    },
    "UploadRights": {
      "type": "string",
      "const": "owned_or_licensed"
    },
    "UploadForm": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "rights": {
          "$ref": "#/$defs/UploadRights"
        },
        "file": {
          "type": "string",
          "contentMediaType": "application/octet-stream",
          "description": "单个上传文件的原始字节。图片、音频、视频分别限 30、100、1024 MiB。"
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "rights",
        "file"
      ],
      "additionalProperties": false
    },
    "UploadFirstFrame": {
      "type": "object",
      "properties": {
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        },
        "width": {
          "type": "integer",
          "minimum": 1,
          "maximum": 65536
        },
        "height": {
          "type": "integer",
          "minimum": 1,
          "maximum": 65536
        }
      },
      "required": [
        "blobId",
        "digest",
        "width",
        "height"
      ],
      "additionalProperties": false
    },
    "UploadFacts": {
      "type": "object",
      "properties": {
        "fileName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 240
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1073741824
        },
        "rights": {
          "$ref": "#/$defs/UploadRights"
        },
        "width": {
          "type": "integer",
          "minimum": 1,
          "maximum": 65536
        },
        "height": {
          "type": "integer",
          "minimum": 1,
          "maximum": 65536
        },
        "sampleRate": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1000000
        },
        "channels": {
          "type": "integer",
          "minimum": 1,
          "maximum": 256
        },
        "hasAudio": {
          "type": "boolean"
        },
        "firstFrame": {
          "$ref": "#/$defs/UploadFirstFrame"
        },
        "previewBlobId": {
          "$ref": "#/$defs/Id"
        }
      },
      "required": [
        "fileName",
        "sizeBytes",
        "rights"
      ],
      "additionalProperties": false
    },
    "UploadAttachment": {
      "type": "object",
      "properties": {
        "source": {
          "$ref": "#/$defs/RevisionRef"
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "mimeType": {
          "$ref": "#/$defs/UploadMime"
        },
        "durationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 86400000
            },
            {
              "type": "null"
            }
          ]
        },
        "facts": {
          "$ref": "#/$defs/UploadFacts"
        }
      },
      "required": [
        "source",
        "blobId",
        "mimeType",
        "durationMs",
        "facts"
      ],
      "additionalProperties": false
    },
    "UploadReceipt": {
      "type": "object",
      "properties": {
        "conversation": {
          "$ref": "#/$defs/Conversation"
        },
        "attachment": {
          "$ref": "#/$defs/UploadAttachment"
        }
      },
      "required": [
        "conversation",
        "attachment"
      ],
      "additionalProperties": false
    },
    "SubtitleStyle": {
      "type": "string",
      "enum": [
        "clean_bottom",
        "social_pop_center",
        "cinema_bilingual"
      ]
    },
    "SubtitleCue": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "endMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 86400000
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "speaker": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        }
      },
      "required": [
        "id",
        "startMs",
        "endMs",
        "text"
      ],
      "additionalProperties": false
    },
    "SubtitleCues": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/SubtitleCue"
      },
      "minItems": 1,
      "maxItems": 10000
    },
    "SubtitleTrack": {
      "type": "object",
      "properties": {
        "format": {
          "type": "string",
          "const": "subtitles"
        },
        "source": {
          "$ref": "#/$defs/RevisionRef"
        },
        "alignment": {
          "type": "string",
          "enum": [
            "tts_word",
            "local_asr"
          ]
        },
        "stylePreset": {
          "$ref": "#/$defs/SubtitleStyle"
        },
        "cues": {
          "$ref": "#/$defs/SubtitleCues"
        },
        "words": {
          "type": "array",
          "maxItems": 100000,
          "items": {
            "$ref": "#/$defs/SpeechBoundary"
          }
        }
      },
      "required": [
        "format",
        "source",
        "alignment",
        "stylePreset",
        "cues"
      ],
      "additionalProperties": false
    },
    "RenderSubtitles": {
      "type": "object",
      "properties": {
        "track": {
          "$ref": "#/$defs/RevisionRef"
        },
        "mode": {
          "type": "string",
          "enum": [
            "burn_in",
            "soft"
          ]
        },
        "otherTracks": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 1,
          "maxItems": 23
        },
        "layout": {
          "$ref": "#/$defs/SubtitleLayout"
        },
        "windows": {
          "$ref": "#/$defs/SubtitleWindows"
        }
      },
      "required": [
        "track",
        "mode"
      ],
      "additionalProperties": false
    },
    "ToolCreateSubtitles": {
      "type": "object",
      "properties": {
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "source": {
          "$ref": "#/$defs/RevisionRef"
        },
        "stylePreset": {
          "$ref": "#/$defs/SubtitleStyle"
        }
      },
      "required": [
        "workId",
        "source"
      ],
      "additionalProperties": false
    },
    "CreateSubtitleTrack": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "source": {
          "$ref": "#/$defs/RevisionRef"
        },
        "stylePreset": {
          "$ref": "#/$defs/SubtitleStyle"
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "source",
        "stylePreset"
      ],
      "additionalProperties": false
    },
    "SaveSubtitleRevision": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "baseRevisionId": {
          "$ref": "#/$defs/Id"
        },
        "stylePreset": {
          "$ref": "#/$defs/SubtitleStyle"
        },
        "cues": {
          "$ref": "#/$defs/SubtitleCues"
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "baseRevisionId",
        "stylePreset",
        "cues"
      ],
      "additionalProperties": false
    },
    "SubtitleReceipt": {
      "type": "object",
      "properties": {
        "artifact": {
          "$ref": "#/$defs/RevisionRef"
        },
        "revisionNumber": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "workId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "cueCount": {
          "type": "integer",
          "minimum": 0,
          "maximum": 10000
        }
      },
      "required": [
        "artifact",
        "revisionNumber",
        "workId"
      ],
      "additionalProperties": false
    },
    "RemixCut": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "durationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        }
      },
      "required": [
        "id",
        "startMs",
        "durationMs"
      ],
      "additionalProperties": false
    },
    "RemixSegment": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 240
        },
        "kind": {
          "type": "string",
          "enum": [
            "video",
            "image"
          ]
        },
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "durationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        },
        "sourceDurationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 86400000
            },
            {
              "type": "null"
            }
          ]
        },
        "originalGain": {
          "anyOf": [
            {
              "type": "number",
              "minimum": 0,
              "maximum": 1
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "id",
        "label",
        "kind",
        "startMs",
        "durationMs",
        "sourceDurationMs",
        "originalGain"
      ],
      "additionalProperties": false
    },
    "RemixTimeline": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "available": {
              "const": false,
              "type": "boolean"
            }
          },
          "required": [
            "available"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "available": {
              "const": true,
              "type": "boolean"
            },
            "revision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 9007199254740991
            },
            "base": {
              "$ref": "#/$defs/RevisionRef"
            },
            "segments": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RemixSegment"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "narrationGain": {
              "anyOf": [
                {
                  "type": "number",
                  "minimum": 0,
                  "maximum": 1
                },
                {
                  "type": "null"
                }
              ]
            },
            "musicGain": {
              "anyOf": [
                {
                  "type": "number",
                  "minimum": 0,
                  "maximum": 1
                },
                {
                  "type": "null"
                }
              ]
            },
            "duckUnderNarration": {
              "type": "boolean"
            },
            "subtitles": {
              "anyOf": [
                {
                  "$ref": "#/$defs/RenderSubtitles"
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "required": [
            "available",
            "revision",
            "base",
            "segments",
            "narrationGain",
            "musicGain",
            "duckUnderNarration",
            "subtitles"
          ],
          "additionalProperties": false
        }
      ]
    },
    "RemixCommand": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "baseRevisionId": {
          "$ref": "#/$defs/Id"
        },
        "segments": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RemixCut"
          },
          "minItems": 1,
          "maxItems": 24
        },
        "originalGain": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "narrationGain": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "musicGain": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "duckUnderNarration": {
          "type": "boolean"
        },
        "subtitles": {
          "anyOf": [
            {
              "$ref": "#/$defs/RenderSubtitles"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "baseRevisionId",
        "segments"
      ],
      "additionalProperties": false
    },
    "StudioRole": {
      "type": "string",
      "enum": [
        "admin",
        "creator"
      ]
    },
    "StudioAccount": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "username": {
          "type": "string",
          "minLength": 1,
          "maxLength": 128
        },
        "role": {
          "$ref": "#/$defs/StudioRole"
        },
        "disabledAt": {
          "anyOf": [
            {
              "type": "string",
              "format": "date-time"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "id",
        "username",
        "role",
        "disabledAt"
      ],
      "additionalProperties": false
    },
    "StudioAccounts": {
      "type": "object",
      "properties": {
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "accounts": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/StudioAccount"
          }
        }
      },
      "required": [
        "revision",
        "accounts"
      ],
      "additionalProperties": false
    },
    "CreateStudioAccount": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "username": {
          "type": "string",
          "pattern": "^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$"
        },
        "password": {
          "type": "string",
          "minLength": 8,
          "maxLength": 512,
          "writeOnly": true
        },
        "role": {
          "$ref": "#/$defs/StudioRole"
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "username",
        "password",
        "role"
      ],
      "additionalProperties": false
    },
    "BudgetPolicy": {
      "type": "object",
      "properties": {
        "scope": {
          "type": "string",
          "enum": [
            "user",
            "workspace"
          ]
        },
        "subjectId": {
          "$ref": "#/$defs/Id"
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "conversationLimitMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        },
        "dayLimitMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        },
        "monthLimitMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "scope",
        "subjectId",
        "revision",
        "conversationLimitMinor",
        "dayLimitMinor",
        "monthLimitMinor"
      ],
      "additionalProperties": false
    },
    "BudgetPolicies": {
      "type": "object",
      "properties": {
        "currency": {
          "type": "string",
          "const": "CNY"
        },
        "policies": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/BudgetPolicy"
          }
        }
      },
      "required": [
        "currency",
        "policies"
      ],
      "additionalProperties": false
    },
    "SaveBudgetPolicy": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "scope": {
          "type": "string",
          "enum": [
            "user",
            "workspace"
          ]
        },
        "subjectId": {
          "$ref": "#/$defs/Id"
        },
        "conversationLimitMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        },
        "dayLimitMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        },
        "monthLimitMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "scope",
        "subjectId",
        "conversationLimitMinor",
        "dayLimitMinor",
        "monthLimitMinor"
      ],
      "additionalProperties": false
    },
    "ExecutionStageTimingsMs": {
      "type": "object",
      "properties": {
        "queueAllocMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "envSetupMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "weightFetchMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "modelLoadMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "inferenceMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "encodeTransferMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "releaseMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "runtimeSetupMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991,
          "description": "挂载（若启用）、上传与远端启动/入队。"
        },
        "driveMountMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991,
          "description": "runtimeSetupMs 中已确认的 Drive 挂载时间，不可相加。"
        },
        "encodeMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "downloadMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        }
      },
      "required": [],
      "additionalProperties": false
    },
    "ColabExecutionEvidence": {
      "type": "object",
      "properties": {
        "requestedGpu": {
          "$ref": "#/$defs/ColabGpuTier"
        },
        "assignedGpu": {
          "$ref": "#/$defs/ColabGpuTier"
        },
        "refusals": {
          "type": "array",
          "minItems": 1,
          "maxItems": 5,
          "items": {
            "type": "object",
            "properties": {
              "gpu": {
                "$ref": "#/$defs/ColabGpuTier"
              },
              "reason": {
                "enum": [
                  "accelerator_rejected",
                  "allocation_precondition_failed"
                ]
              }
            },
            "required": [
              "gpu",
              "reason"
            ],
            "additionalProperties": false
          }
        },
        "measurementSource": {
          "enum": [
            "remote_worker",
            "offline_fixture"
          ],
          "description": "来源未知的老任务省略；只有识别为非模拟的固定版本远端 worker 输出才用于网页实测验收。"
        },
        "driveMounted": {
          "const": true,
          "type": "boolean"
        },
        "driveWeightCache": {
          "type": "object",
          "description": "从成功挂载的 Drive 版本目录取得的完整权重校验回执，只报告版本和本次初始化计数。老任务未取得回执时省略。",
          "properties": {
            "resolvedRevision": {
              "type": "string",
              "pattern": "^[0-9a-f]{40}$"
            },
            "reusedFiles": {
              "type": "integer",
              "minimum": 0,
              "maximum": 5
            },
            "downloadedFiles": {
              "type": "integer",
              "minimum": 0,
              "maximum": 5
            }
          },
          "required": [
            "resolvedRevision",
            "reusedFiles",
            "downloadedFiles"
          ],
          "additionalProperties": false
        },
        "warmReuse": {
          "type": "boolean"
        },
        "batchSize": {
          "type": "integer",
          "minimum": 2,
          "maximum": 9007199254740991
        },
        "runtimeReleased": {
          "type": "boolean"
        },
        "vaeVariant": {
          "enum": [
            "conv",
            "diff"
          ],
          "description": "远端 worker 实际加载的 VAE；未观测时省略。"
        },
        "quantization": {
          "enum": [
            "fp8-cast",
            "fp8-scaled-mm",
            "none"
          ],
          "description": "远端 worker 实际使用的权重量化；none 即 BF16。未观测时省略。"
        },
        "vramGiB": {
          "type": "number",
          "exclusiveMinimum": 0,
          "description": "远端实测单卡显存总量（GiB）；未观测时省略，不按卡档推断。"
        },
        "hostRamTotalGiB": {
          "type": "number",
          "exclusiveMinimum": 0,
          "description": "远端实测主机内存总量（GiB），与显存无关；未观测时省略。"
        }
      },
      "required": [],
      "additionalProperties": false
    },
    "ColabGpuTier": {
      "enum": [
        "A100",
        "H100",
        "G4",
        "L4",
        "T4"
      ]
    },
    "ProviderUsage": {
      "type": "object",
      "properties": {
        "inputTokens": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "outputTokens": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "characters": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "mediaDurationMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "width": {
          "type": "integer",
          "minimum": 1,
          "maximum": 32768
        },
        "height": {
          "type": "integer",
          "minimum": 1,
          "maximum": 32768
        },
        "resolution": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "providerReceiptId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 512
        },
        "externalUnit": {
          "enum": [
            "colab_cu",
            "flow_video_credits",
            "flow_music_credits"
          ]
        },
        "estimatedExternalAmount": {
          "type": "number",
          "minimum": 0
        },
        "observedBalanceDelta": {
          "type": "number"
        },
        "accelerator": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "modelRevision": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "cacheSource": {
          "enum": [
            "ephemeral_download",
            "ephemeral_warm",
            "drive_cache",
            "drive_download",
            "warm_memory",
            "sample_replay"
          ]
        },
        "stageTimingsMs": {
          "$ref": "#/$defs/ExecutionStageTimingsMs"
        },
        "colab": {
          "$ref": "#/$defs/ColabExecutionEvidence",
          "description": "Colab 实例证据。estimatedExternalAmount 是按已测阶段计算的估算，不是账单；observedBalanceDelta 是非归因的账户余额前后差，批次仅在结束时记录。accelerator 是远端实际型号，assignedGpu 仅是 CLI 回执的卡档。"
        },
        "flow": {
          "$ref": "#/$defs/FlowExecutionEvidence",
          "description": "Flow 会员执行证据；视频（flow_video_credits）与音乐（flow_music_credits）严格分开核算。"
        }
      },
      "required": [],
      "additionalProperties": false,
      "minProperties": 1
    },
    "StatementLine": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "providerId": {
              "$ref": "#/$defs/Id"
            },
            "connectionId": {
              "$ref": "#/$defs/Id"
            },
            "providerTaskId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 512
            },
            "requestIdentity": {
              "$ref": "#/$defs/Id"
            },
            "fact": {
              "type": "object",
              "properties": {
                "kind": {
                  "const": "authoritative",
                  "type": "string"
                },
                "billingFactId": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 256
                },
                "sourceRevision": {
                  "type": "string",
                  "pattern": "^(0|[1-9][0-9]{0,39})$"
                },
                "netAmount": {
                  "$ref": "#/$defs/Money"
                },
                "final": {
                  "type": "boolean"
                },
                "evidenceId": {
                  "$ref": "#/$defs/Id"
                }
              },
              "required": [
                "kind",
                "billingFactId",
                "sourceRevision",
                "netAmount",
                "final",
                "evidenceId"
              ],
              "additionalProperties": false
            }
          },
          "required": [
            "providerId",
            "connectionId",
            "fact",
            "providerTaskId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "providerId": {
              "$ref": "#/$defs/Id"
            },
            "connectionId": {
              "$ref": "#/$defs/Id"
            },
            "providerTaskId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 512
            },
            "requestIdentity": {
              "$ref": "#/$defs/Id"
            },
            "fact": {
              "type": "object",
              "properties": {
                "kind": {
                  "const": "authoritative",
                  "type": "string"
                },
                "billingFactId": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 256
                },
                "sourceRevision": {
                  "type": "string",
                  "pattern": "^(0|[1-9][0-9]{0,39})$"
                },
                "netAmount": {
                  "$ref": "#/$defs/Money"
                },
                "final": {
                  "type": "boolean"
                },
                "evidenceId": {
                  "$ref": "#/$defs/Id"
                }
              },
              "required": [
                "kind",
                "billingFactId",
                "sourceRevision",
                "netAmount",
                "final",
                "evidenceId"
              ],
              "additionalProperties": false
            }
          },
          "required": [
            "providerId",
            "connectionId",
            "fact",
            "requestIdentity"
          ],
          "additionalProperties": false
        }
      ]
    },
    "UpdateStudioAccount": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "role": {
          "$ref": "#/$defs/StudioRole"
        },
        "disabled": {
          "type": "boolean"
        },
        "password": {
          "type": "string",
          "minLength": 8,
          "maxLength": 512,
          "writeOnly": true
        }
      },
      "required": [
        "commandId",
        "expectedRevision"
      ],
      "minProperties": 3,
      "additionalProperties": false
    },
    "BudgetPeriod": {
      "type": "object",
      "properties": {
        "limitMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        },
        "usedMinor": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "remainingMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "limitMinor",
        "usedMinor",
        "remainingMinor"
      ],
      "additionalProperties": false
    },
    "BudgetUsage": {
      "type": "object",
      "properties": {
        "conversation": {
          "anyOf": [
            {
              "$ref": "#/$defs/BudgetPeriod"
            },
            {
              "type": "null"
            }
          ]
        },
        "day": {
          "$ref": "#/$defs/BudgetPeriod"
        },
        "month": {
          "$ref": "#/$defs/BudgetPeriod"
        }
      },
      "required": [
        "conversation",
        "day",
        "month"
      ],
      "additionalProperties": false
    },
    "BudgetSummary": {
      "type": "object",
      "properties": {
        "currency": {
          "type": "string",
          "const": "CNY"
        },
        "timeZone": {
          "type": "string",
          "minLength": 1
        },
        "conversationId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "personal": {
          "$ref": "#/$defs/BudgetUsage"
        },
        "workspace": {
          "$ref": "#/$defs/BudgetUsage"
        },
        "effectiveRemainingMinor": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 9007199254740991
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "currency",
        "timeZone",
        "conversationId",
        "personal",
        "workspace",
        "effectiveRemainingMinor"
      ],
      "additionalProperties": false
    },
    "MusicParameters": {
      "type": "object",
      "description": "独立音乐生成参数；与配音（speech）严格分开，不进入旁白字幕管线。",
      "properties": {
        "format": {
          "type": "string",
          "enum": [
            "wav",
            "mp3"
          ]
        },
        "instrumental": {
          "type": "boolean"
        },
        "durationSeconds": {
          "type": "integer",
          "minimum": 1,
          "maximum": 600
        },
        "outputCount": {
          "type": "integer",
          "minimum": 1,
          "maximum": 8,
          "description": "单次操作官方页面产出数量（优先 1；官方页固定一次返回多份时记录真实数量）。"
        }
      },
      "required": [
        "format"
      ],
      "additionalProperties": false
    },
    "ExternalMembershipQuote": {
      "type": "object",
      "description": "绑定提案摘要的网页会员报价。只有未标价的单次会员音乐可将报价和上限同时置空。",
      "properties": {
        "channel": {
          "type": "string",
          "enum": [
            "flow_video",
            "flow_music"
          ]
        },
        "quoteId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "credits": {
          "type": [
            "number",
            "null"
          ],
          "minimum": 0
        },
        "maxCredits": {
          "type": [
            "number",
            "null"
          ],
          "minimum": 0
        },
        "unit": {
          "type": "string",
          "enum": [
            "flow_video_credits",
            "flow_music_credits"
          ]
        },
        "outputCount": {
          "type": "integer",
          "minimum": 1,
          "maximum": 8
        },
        "observedBalance": {
          "type": "number",
          "minimum": 0
        },
        "expiresAt": {
          "$ref": "#/$defs/Time"
        },
        "quotedAt": {
          "$ref": "#/$defs/Time"
        },
        "inputDigest": {
          "$ref": "#/$defs/Digest"
        }
      },
      "required": [
        "channel",
        "quoteId",
        "credits",
        "maxCredits",
        "unit",
        "outputCount",
        "inputDigest"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "channel": {
                "const": "flow_video"
              }
            },
            "required": [
              "channel"
            ]
          },
          "then": {
            "properties": {
              "unit": {
                "const": "flow_video_credits"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "channel": {
                "const": "flow_music"
              }
            },
            "required": [
              "channel"
            ]
          },
          "then": {
            "properties": {
              "unit": {
                "const": "flow_music_credits"
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "credits": {
                "type": "null"
              }
            }
          },
          "then": {
            "properties": {
              "channel": {
                "const": "flow_music"
              },
              "maxCredits": {
                "type": "null"
              },
              "outputCount": {
                "const": 1
              },
              "observedBalance": {
                "type": "number",
                "exclusiveMinimum": 0
              },
              "expiresAt": {
                "$ref": "#/$defs/Time"
              }
            },
            "required": [
              "observedBalance",
              "expiresAt"
            ]
          },
          "else": {
            "properties": {
              "maxCredits": {
                "type": "number"
              }
            }
          }
        }
      ]
    },
    "FlowVideoDownloadOption": {
      "type": "string",
      "enum": [
        "720p_original",
        "1080p_zero_credits",
        "1080p_free",
        "1080p_included",
        "1080p_credits"
      ],
      "description": "Flow 视频实际点击的下载选项分类（受控枚举，不含页面原文）：原生 720p、明确 0 点/免费/已含 1080p，或经授权按积分取回的官方 1080p（1080p_credits，含未显示明确价格的官方标准 1080p 项，仅限已知型号与时长+授权）；不代表实测视频尺寸，实测尺寸以 ProviderUsage.width/height/resolution 为准。"
    },
    "FlowExecutionEvidence": {
      "type": "object",
      "description": "Google Flow 云端浏览器执行证据：记录真实网页实时报价、实际下载选项、各阶段可观测余额与产出数，不含临时网页令牌，不以余额差推算逐笔扣费。",
      "properties": {
        "channel": {
          "type": "string",
          "enum": [
            "flow_video",
            "flow_music"
          ]
        },
        "quoteId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "creditsQuoted": {
          "type": [
            "number",
            "null"
          ],
          "minimum": 0
        },
        "creditsSpent": {
          "type": "number",
          "minimum": 0
        },
        "outputCount": {
          "type": "integer",
          "minimum": 1,
          "maximum": 8
        },
        "downloadOption": {
          "$ref": "#/$defs/FlowVideoDownloadOption"
        },
        "observedBalanceBefore": {
          "type": "number",
          "minimum": 0
        },
        "downloadBalanceBefore": {
          "type": "number",
          "minimum": 0
        },
        "observedBalanceAfter": {
          "type": "number",
          "minimum": 0
        }
      },
      "required": [
        "channel",
        "quoteId",
        "creditsQuoted",
        "outputCount"
      ],
      "additionalProperties": false,
      "allOf": [
        {
          "if": {
            "properties": {
              "creditsQuoted": {
                "type": "null"
              }
            }
          },
          "then": {
            "properties": {
              "channel": {
                "const": "flow_music"
              },
              "outputCount": {
                "const": 1
              }
            }
          }
        },
        {
          "if": {
            "properties": {
              "downloadOption": {
                "type": "string"
              }
            },
            "required": [
              "downloadOption"
            ]
          },
          "then": {
            "properties": {
              "channel": {
                "const": "flow_video"
              }
            }
          }
        }
      ]
    },
    "EditRange": {
      "type": "object",
      "properties": {
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "endMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 86400000
        }
      },
      "required": [
        "startMs",
        "endMs"
      ],
      "additionalProperties": false
    },
    "EditSource": {
      "type": "object",
      "properties": {
        "ref": {
          "$ref": "#/$defs/RevisionRef"
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 240
        },
        "blobId": {
          "$ref": "#/$defs/Id"
        },
        "previewBlobId": {
          "$ref": "#/$defs/Id"
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        },
        "durationMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 86400000
        },
        "hasAudio": {
          "type": "boolean"
        },
        "width": {
          "type": "integer",
          "minimum": 0
        },
        "height": {
          "type": "integer",
          "minimum": 0
        }
      },
      "required": [
        "ref",
        "name",
        "blobId",
        "previewBlobId",
        "digest",
        "durationMs",
        "hasAudio"
      ],
      "additionalProperties": false
    },
    "EditCandidate": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "slot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 23
        },
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "endMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 86400000
        },
        "reason": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "kind": {
          "type": "string",
          "enum": [
            "speech",
            "pause",
            "scene",
            "ambient"
          ]
        },
        "quality": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100
        },
        "duplicateOf": {
          "$ref": "#/$defs/Id"
        },
        "frameMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "locked": {
          "type": "boolean"
        },
        "reviewHint": {
          "type": "string",
          "enum": [
            "low_confidence",
            "fact",
            "repeat",
            "correction"
          ]
        },
        "risks": {
          "type": "array",
          "items": {
            "type": "string",
            "enum": [
              "repeat",
              "low_confidence",
              "correction",
              "fact",
              "negation",
              "tail",
              "number",
              "condition"
            ]
          },
          "maxItems": 8
        },
        "sentence": {
          "$ref": "#/$defs/Id"
        },
        "requiredRange": {
          "type": "boolean"
        },
        "dialogue": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500,
          "description": "实拍模式本地识别的对白摘录；仅本地核对与显式授权联合精选时外发，禁止由聊天工具或旧无声路径泄露。"
        },
        "audioState": {
          "type": "string",
          "enum": [
            "silent",
            "ambient",
            "speech",
            "speech_unverified"
          ],
          "description": "本地声学与识音状态，不含对白原文。"
        },
        "distinctAudio": {
          "type": "boolean",
          "description": "画面与已有候选近似但本地对白或声学特征显著不同，不可凭相似动作静默删去。"
        },
        "modelRecommended": {
          "type": "boolean",
          "description": "模型认为可能重要但非用户硬性锁定；不阻止用户直接删去或分割。"
        },
        "craftSignals": {
          "$ref": "#/$defs/EditCraftSignals"
        }
      },
      "required": [
        "id",
        "slot",
        "startMs",
        "endMs",
        "reason",
        "label",
        "kind",
        "locked"
      ],
      "additionalProperties": false
    },
    "FramingPreset": {
      "type": "string",
      "enum": [
        "tight_upper",
        "tight_center",
        "tight_left",
        "tight_right"
      ],
      "description": "受控近景构图预设（固定缩放与锚点，禁止任意裁切坐标；tight_left/tight_right 仅限短边 >=720 的竖屏镜头且由视觉模型确认单侧主体平稳）。"
    },
    "EditCraftSignals": {
      "type": "object",
      "properties": {
        "speechLeadInMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000,
          "description": "首词前可用前导毫秒数（已扣 >=150ms 护词余量；已容忍底噪、早起 VAD 与 <=200ms 短瞬态）。"
        },
        "speechTailMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000,
          "description": "末词后至段尾时长（毫秒）。"
        },
        "headMotion": {
          "type": "string",
          "enum": [
            "still",
            "gentle",
            "active"
          ]
        },
        "tailMotion": {
          "type": "string",
          "enum": [
            "still",
            "gentle",
            "active"
          ]
        },
        "postDialogueExit": {
          "type": "boolean",
          "description": "仅源尾无词非长静止段、且紧跟同源对白后时为 true（中段间隙一律不标）。"
        }
      },
      "additionalProperties": false,
      "description": "本地提取的纯数值/枚举声画边界信号，不含任何对白原文。"
    },
    "EditAssembly": {
      "type": "object",
      "properties": {
        "lCuts": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "fromId": {
                "$ref": "#/$defs/Id"
              },
              "toId": {
                "$ref": "#/$defs/Id"
              },
              "leadMs": {
                "type": "integer",
                "minimum": 300,
                "maximum": 1200
              }
            },
            "required": [
              "fromId",
              "toId",
              "leadMs"
            ],
            "additionalProperties": false
          },
          "maxItems": 12
        },
        "covers": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "targetId": {
                "$ref": "#/$defs/Id"
              },
              "coverId": {
                "$ref": "#/$defs/Id"
              },
              "framing": {
                "$ref": "#/$defs/FramingPreset"
              },
              "trimStartMs": {
                "type": "integer",
                "minimum": 0,
                "maximum": 600,
                "description": "可选：压去短对白目标开头无词空白毫秒数（50ms 步进，保留 >=150ms 词前保护与 >=600ms 短句）。"
              },
              "coverOffsetMs": {
                "type": "integer",
                "minimum": 0,
                "maximum": 800,
                "description": "可选：覆盖画面在相邻下镜内的起始偏移（>=trimStartMs，额外余量 <=200ms，终点不超过下镜安全前导）。"
              }
            },
            "required": [
              "targetId",
              "coverId"
            ],
            "additionalProperties": false
          },
          "maxItems": 12
        },
        "framings": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "candidateId": {
                "$ref": "#/$defs/Id"
              },
              "preset": {
                "$ref": "#/$defs/FramingPreset"
              }
            },
            "required": [
              "candidateId",
              "preset"
            ],
            "additionalProperties": false
          },
          "maxItems": 24
        }
      },
      "additionalProperties": false,
      "description": "仅全范围「画面+对白」联合精选产出的声画衔接与近景修饰方案；手改/分割/局部授权/锁段/纯画面/口播一律不产出不继承。"
    },
    "EditDecision": {
      "type": "object",
      "properties": {
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 2147483647
        },
        "plan": {
          "$ref": "#/$defs/RevisionRef"
        },
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/EditCandidate"
          },
          "minItems": 1,
          "maxItems": 10000
        },
        "order": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "minItems": 0,
          "maxItems": 10000
        },
        "durationMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 2073600000
        },
        "semantic": {
          "type": "boolean"
        },
        "summary": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1000
        },
        "captions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "minItems": 0,
          "maxItems": 24
        },
        "budgetMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 120000
        },
        "variant": {
          "type": "string",
          "enum": [
            "target",
            "complete",
            "custom"
          ]
        },
        "canvas": {
          "type": "string",
          "enum": [
            "auto",
            "landscape",
            "portrait",
            "source"
          ]
        },
        "coverage": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "requirement": {
                "type": "string",
                "minLength": 1,
                "maxLength": 80
              },
              "candidates": {
                "type": "array",
                "items": {
                  "$ref": "#/$defs/Id"
                },
                "maxItems": 10000
              },
              "state": {
                "type": "string",
                "enum": [
                  "review",
                  "missing",
                  "omitted",
                  "conflict"
                ]
              }
            },
            "required": [
              "requirement",
              "candidates",
              "state"
            ],
            "additionalProperties": false
          },
          "maxItems": 12
        },
        "complete": {
          "type": "object",
          "properties": {
            "order": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/Id"
              },
              "maxItems": 10000
            },
            "durationMs": {
              "type": "integer",
              "minimum": 1,
              "maximum": 120000
            }
          },
          "required": [
            "order",
            "durationMs"
          ],
          "additionalProperties": false
        },
        "semanticScope": {
          "type": "string",
          "enum": [
            "none",
            "visual_only",
            "visual_and_dialogue"
          ],
          "description": "本版实际使用的模型精选范围；缺省按 semantic 推断。"
        },
        "asrStatus": {
          "type": "string",
          "enum": [
            "ready",
            "partial",
            "skipped_not_needed",
            "skipped_silent",
            "skipped_limit",
            "unavailable",
            "busy",
            "degraded"
          ],
          "description": "实拍模式本地对白识别状态，如实区分正常、跳过与降级。"
        },
        "asrNote": {
          "type": "string",
          "minLength": 1,
          "maxLength": 400,
          "description": "实拍模式本地识音降级或证据范围说明（不含对白原文）。"
        },
        "assembly": {
          "$ref": "#/$defs/EditAssembly"
        }
      },
      "required": [
        "revision",
        "plan",
        "items",
        "order",
        "durationMs",
        "semantic",
        "summary",
        "captions"
      ],
      "additionalProperties": false
    },
    "EditJob": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "workId": {
          "$ref": "#/$defs/Id"
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 2147483647
        },
        "mode": {
          "type": "string",
          "enum": [
            "speech",
            "highlights"
          ]
        },
        "goal": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        "targetMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 120000
        },
        "sources": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/EditSource"
          },
          "minItems": 1,
          "maxItems": 24
        },
        "state": {
          "type": "string",
          "enum": [
            "queued",
            "running",
            "ready",
            "failed",
            "cancelled",
            "submitted"
          ]
        },
        "stage": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "createdAt": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64
        },
        "updatedAt": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64
        },
        "analysisMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 2147483647
        },
        "decision": {
          "$ref": "#/$defs/EditDecision"
        },
        "runId": {
          "$ref": "#/$defs/Id"
        },
        "confirmedCaptions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RevisionRef"
          },
          "maxItems": 24
        },
        "model": {
          "$ref": "#/$defs/ModelBinding"
        },
        "contentAnalysisMs": {
          "type": "integer",
          "minimum": 0
        },
        "contentConsent": {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "plan": {
              "$ref": "#/$defs/RevisionRef"
            },
            "captions": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RevisionRef"
              },
              "minItems": 0,
              "maxItems": 24
            },
            "range": {
              "type": "object",
              "properties": {
                "first": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 9999
                },
                "last": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 9999
                }
              },
              "required": [
                "first",
                "last"
              ],
              "additionalProperties": false
            },
            "contentScope": {
              "type": "string",
              "enum": [
                "visual_only",
                "visual_and_dialogue"
              ],
              "description": "本次外发授权范围；缺省按 visual_only 处理，绝不暗扩对白外发。"
            }
          },
          "required": [
            "commandId",
            "plan",
            "captions"
          ],
          "additionalProperties": false
        },
        "confirmedReview": {
          "const": true,
          "description": "本版确认命令含用户回听声明。缺省不推定已核对。"
        },
        "confirmedMode": {
          "type": "string",
          "enum": [
            "soft",
            "burn_in"
          ]
        },
        "sourceGoal": {
          "type": "string",
          "minLength": 1,
          "maxLength": 4000
        },
        "analysisQueueMs": {
          "type": "integer",
          "minimum": 0
        },
        "decodeMs": {
          "type": "integer",
          "minimum": 0
        },
        "selectMs": {
          "type": "integer",
          "minimum": 0
        },
        "cacheHits": {
          "type": "integer",
          "minimum": 0
        },
        "sentCalls": {
          "type": "integer",
          "minimum": 0
        },
        "derivedFrom": {
          "type": "object",
          "description": "从已提交选段派生继续调整时的来源与视频基准绑定；旧任务、旧运行、旧选段、已认可内容与定稿均不可改写。",
          "properties": {
            "jobId": {
              "$ref": "#/$defs/Id"
            },
            "decisionRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "plan": {
              "$ref": "#/$defs/RevisionRef"
            },
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "baseVideo": {
              "$ref": "#/$defs/RevisionRef"
            },
            "target": {
              "type": "object",
              "properties": {
                "groupId": {
                  "$ref": "#/$defs/Id"
                },
                "itemId": {
                  "$ref": "#/$defs/Id"
                }
              },
              "required": [
                "groupId",
                "itemId"
              ],
              "additionalProperties": false
            }
          },
          "required": [
            "jobId",
            "decisionRevision",
            "plan",
            "baseVideo",
            "target"
          ],
          "additionalProperties": false
        }
      },
      "required": [
        "id",
        "workId",
        "revision",
        "mode",
        "goal",
        "targetMs",
        "sources",
        "state",
        "stage",
        "createdAt",
        "updatedAt"
      ],
      "additionalProperties": false
    },
    "EditJobs": {
      "type": "object",
      "properties": {
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/EditJob"
          },
          "minItems": 0,
          "maxItems": 100
        }
      },
      "required": [
        "items"
      ],
      "additionalProperties": false
    },
    "EditCommand": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "const": "revise"
            },
            "order": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/Id"
              },
              "minItems": 0,
              "maxItems": 10000
            },
            "locked": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/Id"
              },
              "minItems": 0,
              "maxItems": 10000
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action",
            "order",
            "locked"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "const": "confirm"
            },
            "plan": {
              "$ref": "#/$defs/RevisionRef"
            },
            "captions": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RevisionRef"
              },
              "minItems": 0,
              "maxItems": 24
            },
            "subtitleMode": {
              "type": "string",
              "enum": [
                "soft",
                "burn_in"
              ]
            },
            "reviewed": {
              "type": "boolean",
              "const": true
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action",
            "plan",
            "captions",
            "subtitleMode"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "enum": [
                "cancel",
                "retry",
                "reopen"
              ]
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "const": "analyze_content"
            },
            "plan": {
              "$ref": "#/$defs/RevisionRef"
            },
            "model": {
              "$ref": "#/$defs/ModelBinding"
            },
            "captions": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RevisionRef"
              },
              "minItems": 0,
              "maxItems": 24
            },
            "allowTransfer": {
              "type": "boolean",
              "const": true
            },
            "range": {
              "type": "object",
              "properties": {
                "first": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 9999
                },
                "last": {
                  "type": "integer",
                  "minimum": 0,
                  "maximum": 9999
                }
              },
              "required": [
                "first",
                "last"
              ],
              "additionalProperties": false
            },
            "contentScope": {
              "type": "string",
              "enum": [
                "visual_only",
                "visual_and_dialogue"
              ],
              "description": "实拍内容精选授权范围；缺省严格按 visual_only，仅用户显式选择并确认后允许 visual_and_dialogue。"
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action",
            "plan",
            "model",
            "captions",
            "allowTransfer"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "const": "split"
            },
            "candidateId": {
              "$ref": "#/$defs/Id"
            },
            "atMs": {
              "type": "integer",
              "minimum": 1,
              "maximum": 86399999
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action",
            "candidateId",
            "atMs"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "const": "choose"
            },
            "plan": {
              "$ref": "#/$defs/RevisionRef"
            },
            "captions": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RevisionRef"
              },
              "minItems": 0,
              "maxItems": 24
            },
            "variant": {
              "type": "string",
              "enum": [
                "target",
                "complete",
                "refresh"
              ]
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action",
            "plan",
            "captions",
            "variant"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "const": "requirements"
            },
            "plan": {
              "$ref": "#/$defs/RevisionRef"
            },
            "captions": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RevisionRef"
              },
              "minItems": 0,
              "maxItems": 24
            },
            "requirements": {
              "type": "array",
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 80
              },
              "maxItems": 12
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action",
            "plan",
            "captions",
            "requirements"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "const": "canvas"
            },
            "plan": {
              "$ref": "#/$defs/RevisionRef"
            },
            "captions": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RevisionRef"
              },
              "minItems": 0,
              "maxItems": 24
            },
            "canvas": {
              "type": "string",
              "enum": [
                "auto",
                "landscape",
                "portrait",
                "source"
              ]
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action",
            "plan",
            "captions",
            "canvas"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "commandId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "action": {
              "type": "string",
              "const": "derive"
            },
            "decisionRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "plan": {
              "$ref": "#/$defs/RevisionRef"
            },
            "baseVideo": {
              "$ref": "#/$defs/RevisionRef"
            }
          },
          "required": [
            "commandId",
            "expectedRevision",
            "action",
            "decisionRevision",
            "plan",
            "baseVideo"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ToolEditVideo": {
      "oneOf": [
        {
          "type": "object",
          "properties": {
            "action": {
              "type": "string",
              "const": "direct"
            },
            "workId": {
              "$ref": "#/$defs/Id"
            },
            "clips": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "source": {
                    "$ref": "#/$defs/RevisionRef"
                  },
                  "startMs": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 86400000
                  },
                  "endMs": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 86400000
                  },
                  "gain": {
                    "type": "number",
                    "minimum": 0,
                    "maximum": 1
                  },
                  "fitMode": {
                    "$ref": "#/$defs/RenderFitMode"
                  },
                  "framing": {
                    "$ref": "#/$defs/FramingPreset"
                  },
                  "timeAnchors": {
                    "$ref": "#/$defs/VisualTimeAnchors"
                  },
                  "flipHorizontal": {
                    "type": "boolean"
                  }
                },
                "required": [
                  "source",
                  "startMs",
                  "endMs"
                ],
                "additionalProperties": false
              },
              "minItems": 1,
              "maxItems": 100
            },
            "music": {
              "$ref": "#/$defs/RevisionRef"
            },
            "musicGain": {
              "type": "number",
              "minimum": 0,
              "maximum": 1
            },
            "subtitles": {
              "$ref": "#/$defs/RenderSubtitles"
            },
            "audioMix": {
              "$ref": "#/$defs/MixedConcatAudioMix"
            },
            "dataCards": {
              "$ref": "#/$defs/MixedConcatDataCards"
            },
            "visualPatches": {
              "$ref": "#/$defs/EditVisualPatches"
            },
            "audioProtection": {
              "$ref": "#/$defs/MixedConcatAudioProtection"
            },
            "autoQc": {
              "type": "boolean"
            }
          },
          "required": [
            "action",
            "workId",
            "clips"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "description": "对已剪的 mixed_concat 或 timed_narrated_concat 受理版做局部换画面、只换音乐、调混音/字幕布局或加数据字卡；保留历史版本并直接复用未变原素材。",
          "properties": {
            "action": {
              "type": "string",
              "const": "patch"
            },
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "baseRevisionId": {
              "$ref": "#/$defs/Id"
            },
            "pictureReplacements": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/EditPictureReplacement"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "music": {
              "anyOf": [
                {
                  "$ref": "#/$defs/EditMusicPatch"
                },
                {
                  "type": "null"
                }
              ]
            },
            "originalGain": {
              "type": "number",
              "minimum": 0,
              "maximum": 1
            },
            "segmentGains": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/EditSegmentGain"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "narrationGain": {
              "type": "number",
              "minimum": 0,
              "maximum": 1
            },
            "audioMix": {
              "anyOf": [
                {
                  "$ref": "#/$defs/MixedConcatAudioMix"
                },
                {
                  "type": "null"
                }
              ]
            },
            "subtitles": {
              "anyOf": [
                {
                  "$ref": "#/$defs/RenderSubtitles"
                },
                {
                  "type": "null"
                }
              ]
            },
            "dataCards": {
              "anyOf": [
                {
                  "$ref": "#/$defs/MixedConcatDataCards"
                },
                {
                  "type": "null"
                }
              ]
            },
            "restoreRunId": {
              "$ref": "#/$defs/Id"
            },
            "restoreRevisionId": {
              "$ref": "#/$defs/Id"
            },
            "segmentTransforms": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/EditSegmentTransform"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "visualPatches": {
              "anyOf": [
                {
                  "$ref": "#/$defs/EditVisualPatches"
                },
                {
                  "type": "null"
                }
              ]
            },
            "audioProtection": {
              "anyOf": [
                {
                  "$ref": "#/$defs/MixedConcatAudioProtection"
                },
                {
                  "type": "null"
                }
              ]
            },
            "autoQc": {
              "type": "boolean"
            }
          },
          "required": [
            "action",
            "runId",
            "baseRevisionId"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "description": "对独立视频（无 Frame 原始分镜底稿）按 startMs+endMs 区间局部换画或加配乐/字幕/贴片，保留原文件。",
          "properties": {
            "action": {
              "type": "string",
              "const": "patch"
            },
            "workId": {
              "$ref": "#/$defs/Id"
            },
            "sourceVideo": {
              "$ref": "#/$defs/RevisionRef"
            },
            "pictureReplacements": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/EditStandalonePictureReplacement"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "music": {
              "anyOf": [
                {
                  "$ref": "#/$defs/EditMusicPatch"
                },
                {
                  "type": "null"
                }
              ]
            },
            "originalGain": {
              "type": "number",
              "minimum": 0,
              "maximum": 1
            },
            "audioMix": {
              "anyOf": [
                {
                  "$ref": "#/$defs/MixedConcatAudioMix"
                },
                {
                  "type": "null"
                }
              ]
            },
            "subtitles": {
              "anyOf": [
                {
                  "$ref": "#/$defs/RenderSubtitles"
                },
                {
                  "type": "null"
                }
              ]
            },
            "dataCards": {
              "anyOf": [
                {
                  "$ref": "#/$defs/MixedConcatDataCards"
                },
                {
                  "type": "null"
                }
              ]
            },
            "segmentTransforms": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/EditSegmentTransform"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "visualPatches": {
              "anyOf": [
                {
                  "$ref": "#/$defs/EditVisualPatches"
                },
                {
                  "type": "null"
                }
              ]
            },
            "audioProtection": {
              "anyOf": [
                {
                  "$ref": "#/$defs/MixedConcatAudioProtection"
                },
                {
                  "type": "null"
                }
              ]
            },
            "autoQc": {
              "type": "boolean"
            }
          },
          "required": [
            "action",
            "workId",
            "sourceVideo"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "action": {
              "type": "string",
              "const": "recut"
            },
            "runId": {
              "$ref": "#/$defs/Id"
            },
            "baseRevisionId": {
              "$ref": "#/$defs/Id"
            },
            "keep": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/EditRange"
              },
              "minItems": 1,
              "maxItems": 100
            },
            "gain": {
              "type": "number",
              "minimum": 0,
              "maximum": 1
            },
            "restoreRevisionId": {
              "$ref": "#/$defs/Id"
            },
            "restoreRunId": {
              "$ref": "#/$defs/Id"
            },
            "restoreHeadMs": {
              "type": "integer",
              "minimum": 1,
              "maximum": 1800000,
              "description": "从第一段原片入点之前恢复指定毫秒，不改变其余保留段。"
            },
            "autoQc": {
              "type": "boolean"
            }
          },
          "required": [
            "action",
            "runId",
            "baseRevisionId",
            "keep"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "action": {
              "type": "string",
              "const": "suggest"
            },
            "workId": {
              "$ref": "#/$defs/Id"
            },
            "mode": {
              "type": "string",
              "enum": [
                "speech",
                "highlights"
              ]
            },
            "goal": {
              "type": "string",
              "minLength": 1,
              "maxLength": 2000
            },
            "targetMs": {
              "type": "integer",
              "minimum": 1,
              "maximum": 120000
            },
            "sources": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/RevisionRef"
              },
              "minItems": 1,
              "maxItems": 24
            },
            "mustKeep": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "slot": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 23
                  },
                  "startMs": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 86400000
                  },
                  "endMs": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 86400000
                  }
                },
                "required": [
                  "slot",
                  "startMs",
                  "endMs"
                ],
                "additionalProperties": false
              },
              "minItems": 0,
              "maxItems": 100
            }
          },
          "required": [
            "action",
            "workId",
            "mode",
            "goal",
            "targetMs",
            "sources"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "action": {
              "type": "string",
              "const": "read"
            },
            "jobId": {
              "$ref": "#/$defs/Id"
            },
            "revision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647,
              "description": "可选：读取指定历史选段版本并与当前版本做只读差异对照，不改动任何状态。"
            }
          },
          "required": [
            "action"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "action": {
              "type": "string",
              "const": "revise"
            },
            "jobId": {
              "$ref": "#/$defs/Id"
            },
            "expectedRevision": {
              "type": "integer",
              "minimum": 1,
              "maximum": 2147483647
            },
            "order": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/Id"
              },
              "minItems": 0,
              "maxItems": 10000
            },
            "locked": {
              "type": "array",
              "items": {
                "$ref": "#/$defs/Id"
              },
              "minItems": 0,
              "maxItems": 10000
            }
          },
          "required": [
            "action",
            "jobId",
            "expectedRevision",
            "order",
            "locked"
          ],
          "additionalProperties": false
        },
        {
          "type": "object",
          "properties": {
            "action": {
              "type": "string",
              "const": "select_revision"
            },
            "workId": {
              "$ref": "#/$defs/Id"
            },
            "artifactId": {
              "$ref": "#/$defs/Id"
            },
            "revisionId": {
              "$ref": "#/$defs/Id"
            },
            "verdict": {
              "type": "string",
              "enum": [
                "recommend",
                "reject"
              ]
            },
            "comparedRevisionId": {
              "$ref": "#/$defs/Id"
            },
            "unresolved": {
              "type": "array",
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 300
              },
              "maxItems": 12
            },
            "reason": {
              "type": "string",
              "minLength": 1,
              "maxLength": 500
            }
          },
          "required": [
            "action",
            "artifactId",
            "revisionId"
          ],
          "additionalProperties": false
        }
      ]
    },
    "ArchiveConversationBody": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "ArchivedConversation": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "archivedAt": {
          "$ref": "#/$defs/Time"
        }
      },
      "required": [
        "id",
        "archivedAt"
      ],
      "additionalProperties": false
    },
    "OpenUploadSession": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        },
        "fileName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 240
        },
        "mimeType": {
          "type": "string"
        },
        "rights": {
          "$ref": "#/$defs/UploadRights"
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1073741824
        },
        "chunkSize": {
          "type": "integer",
          "minimum": 262144,
          "maximum": 8388608
        }
      },
      "required": [
        "commandId",
        "expectedRevision",
        "fileName",
        "rights",
        "sizeBytes"
      ],
      "additionalProperties": false
    },
    "CompleteUploadSession": {
      "type": "object",
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "digest": {
          "$ref": "#/$defs/Digest"
        }
      },
      "required": [],
      "additionalProperties": false
    },
    "UploadSessionState": {
      "type": "object",
      "properties": {
        "uploadId": {
          "$ref": "#/$defs/Id"
        },
        "chunkSize": {
          "type": "integer",
          "minimum": 1,
          "maximum": 8388608
        },
        "totalChunks": {
          "type": "integer",
          "minimum": 1,
          "maximum": 4096
        },
        "uploadedChunks": {
          "type": "array",
          "items": {
            "type": "integer",
            "minimum": 0,
            "maximum": 4095
          },
          "maxItems": 4096
        },
        "completedReceipt": {
          "$ref": "#/$defs/UploadReceipt"
        }
      },
      "required": [
        "uploadId",
        "chunkSize",
        "totalChunks",
        "uploadedChunks"
      ],
      "additionalProperties": false
    },
    "UploadChunkReceipt": {
      "type": "object",
      "properties": {
        "uploadId": {
          "$ref": "#/$defs/Id"
        },
        "chunkIndex": {
          "type": "integer",
          "minimum": 0,
          "maximum": 4095
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 1,
          "maximum": 8388608
        }
      },
      "required": [
        "uploadId",
        "chunkIndex",
        "sizeBytes"
      ],
      "additionalProperties": false
    },
    "ClientTiming": {
      "type": "object",
      "properties": {
        "source": {
          "type": "string",
          "enum": [
            "submitted",
            "reconnected"
          ]
        },
        "attachmentWaitMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 3600000
        },
        "clientTtftMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 3600000
            },
            {
              "type": "null"
            }
          ]
        },
        "submitToAckMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 3600000
            },
            {
              "type": "null"
            }
          ]
        },
        "ackToFirstDeltaMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 3600000
            },
            {
              "type": "null"
            }
          ]
        },
        "streamOpenToFirstDeltaMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 3600000
            },
            {
              "type": "null"
            }
          ]
        },
        "deltaToPaintMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 3600000
        },
        "firstBatchChars": {
          "type": "integer",
          "minimum": 0,
          "maximum": 3600000
        }
      },
      "required": [
        "source",
        "clientTtftMs",
        "submitToAckMs",
        "ackToFirstDeltaMs",
        "streamOpenToFirstDeltaMs",
        "deltaToPaintMs",
        "firstBatchChars"
      ],
      "additionalProperties": false
    },
    "TimingRecorded": {
      "type": "object",
      "properties": {
        "recorded": {
          "type": "boolean",
          "const": true
        }
      },
      "required": [
        "recorded"
      ],
      "additionalProperties": false
    },
    "DiagnosticRun": {
      "type": "object",
      "properties": {
        "runId": {
          "$ref": "#/$defs/Id"
        },
        "state": {
          "$ref": "#/$defs/RunState"
        },
        "admittedAt": {
          "$ref": "#/$defs/Time"
        },
        "firstPlayableMs": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        },
        "batchMs": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        },
        "firstRevisionMs": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        }
      },
      "required": [
        "runId",
        "state",
        "admittedAt",
        "firstPlayableMs",
        "batchMs"
      ],
      "additionalProperties": false
    },
    "DiagnosticAnalysis": {
      "type": "object",
      "properties": {
        "jobId": {
          "$ref": "#/$defs/Id"
        },
        "state": {
          "type": "string",
          "enum": [
            "queued",
            "running",
            "ready",
            "failed",
            "cancelled",
            "submitted"
          ]
        },
        "analysisMs": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        },
        "contentAnalysisMs": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        },
        "analysisQueueMs": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        },
        "decodeMs": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        },
        "selectMs": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        },
        "cacheHits": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        },
        "sentCalls": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 0
        }
      },
      "required": [
        "jobId",
        "state",
        "analysisMs"
      ],
      "additionalProperties": false
    },
    "RequestDiagnostics": {
      "type": "object",
      "properties": {
        "diagnostic": {
          "type": "object",
          "properties": {
            "requestId": {
              "$ref": "#/$defs/Id"
            },
            "conversationId": {
              "$ref": "#/$defs/Id"
            },
            "queueMs": {
              "type": "integer",
              "minimum": 0,
              "maximum": 86400000
            },
            "prepareMs": {
              "type": [
                "integer",
                "null"
              ],
              "minimum": 0
            },
            "serverTtftMs": {
              "type": [
                "integer",
                "null"
              ],
              "minimum": 0
            },
            "firstTextOffsetMs": {
              "type": [
                "integer",
                "null"
              ],
              "minimum": 0
            },
            "outcome": {
              "type": "string",
              "enum": [
                "completed",
                "stopped",
                "failed"
              ]
            },
            "tools": {
              "type": "array",
              "items": {
                "type": "object"
              }
            },
            "upstreamCalls": {
              "type": "array",
              "items": {
                "type": "object"
              }
            },
            "client": {
              "anyOf": [
                {
                  "$ref": "#/$defs/ClientTiming"
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "required": [
            "requestId",
            "conversationId",
            "queueMs",
            "prepareMs",
            "serverTtftMs",
            "firstTextOffsetMs",
            "outcome",
            "tools",
            "upstreamCalls",
            "client"
          ],
          "additionalProperties": true
        },
        "readable": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100000
        },
        "runs": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/DiagnosticRun"
          },
          "maxItems": 2048
        },
        "analyses": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/DiagnosticAnalysis"
          },
          "maxItems": 2048
        }
      },
      "required": [
        "diagnostic",
        "readable",
        "runs",
        "analyses"
      ],
      "additionalProperties": false
    },
    "EditJudgments": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "$ref": "#/$defs/Id"
          },
          "label": {
            "type": "string",
            "minLength": 1,
            "maxLength": 180
          },
          "reason": {
            "type": "string",
            "minLength": 1,
            "maxLength": 420
          },
          "keep": {
            "type": "boolean"
          },
          "required": {
            "type": "boolean"
          },
          "position": {
            "type": "integer",
            "minimum": 0,
            "maximum": 10000
          },
          "framing": {
            "type": "string",
            "enum": [
              "normal",
              "tight_upper",
              "tight_center",
              "tight_left",
              "tight_right"
            ]
          },
          "reactionHead": {
            "type": "boolean"
          },
          "exitRole": {
            "type": "string",
            "enum": [
              "natural_exit",
              "redundant",
              "unusable"
            ]
          }
        },
        "required": [
          "id",
          "label",
          "reason",
          "keep",
          "required",
          "position"
        ],
        "additionalProperties": false
      },
      "minItems": 1,
      "maxItems": 48
    },
    "EditNarrative": {
      "type": "object",
      "properties": {
        "order": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "minItems": 1,
          "maxItems": 528
        },
        "required": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/Id"
          },
          "minItems": 0,
          "maxItems": 528
        },
        "summary": {
          "type": "string",
          "minLength": 1,
          "maxLength": 440
        },
        "craft": {
          "$ref": "#/$defs/EditAssembly"
        }
      },
      "required": [
        "order",
        "required",
        "summary"
      ],
      "additionalProperties": false
    },
    "HexColor": {
      "type": "string",
      "pattern": "^#[0-9A-Fa-f]{6}$"
    },
    "VisualTimeAnchor": {
      "type": "object",
      "properties": {
        "sourceMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 86400000
        },
        "targetMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        }
      },
      "required": [
        "sourceMs",
        "targetMs"
      ],
      "additionalProperties": false
    },
    "VisualTimeAnchors": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/VisualTimeAnchor"
      },
      "minItems": 2,
      "maxItems": 16,
      "description": "单调受限(0.25x-4x)分段画面重定时锚点，不改原声。"
    },
    "NormalizedTrackKeyframe": {
      "type": "object",
      "properties": {
        "timeMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1800000
        },
        "x": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "y": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "width": {
          "type": "number",
          "exclusiveMinimum": 0,
          "maximum": 1
        },
        "height": {
          "type": "number",
          "exclusiveMinimum": 0,
          "maximum": 1
        },
        "rotationDeg": {
          "type": "number",
          "minimum": -45,
          "maximum": 45
        }
      },
      "required": [
        "timeMs",
        "x",
        "y",
        "width",
        "height"
      ],
      "additionalProperties": false
    },
    "VisualPatchFitMode": {
      "type": "string",
      "enum": [
        "contain",
        "cover",
        "stretch"
      ]
    },
    "NormalizedCropBox": {
      "type": "object",
      "description": "图片贴片的归一化源图裁切框（0–1 比例，x+width<=1 且 y+height<=1），用于只取已绑定参考图中的目标局部区域。",
      "properties": {
        "x": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "y": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "width": {
          "type": "number",
          "exclusiveMinimum": 0,
          "maximum": 1
        },
        "height": {
          "type": "number",
          "exclusiveMinimum": 0,
          "maximum": 1
        }
      },
      "required": [
        "x",
        "y",
        "width",
        "height"
      ],
      "additionalProperties": false
    },
    "MixedConcatVisualPatch": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "kind": {
          "$ref": "#/$defs/VisualPatchKind"
        },
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1799999
        },
        "endMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        },
        "keyframes": {
          "$ref": "#/$defs/VisualPatchKeyframes"
        },
        "opacity": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "blurStrength": {
          "type": "number",
          "minimum": 1,
          "maximum": 40
        },
        "backdropBlur": {
          "type": "number",
          "minimum": 0,
          "maximum": 40
        },
        "feather": {
          "type": "number",
          "minimum": 0,
          "maximum": 0.45
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 80
        },
        "textColor": {
          "$ref": "#/$defs/HexColor"
        },
        "backgroundColor": {
          "$ref": "#/$defs/HexColor"
        },
        "backgroundOpacity": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "fontWeight": {
          "type": "string",
          "enum": [
            "regular",
            "bold"
          ]
        },
        "fitMode": {
          "$ref": "#/$defs/VisualPatchFitMode"
        },
        "inputSlot": {
          "type": "integer",
          "minimum": 0,
          "maximum": 35
        },
        "sourceCrop": {
          "$ref": "#/$defs/NormalizedCropBox"
        },
        "trackRegion": {
          "type": "boolean"
        },
        "fontSize": {
          "type": "integer",
          "minimum": 12,
          "maximum": 120
        },
        "outlineColor": {
          "$ref": "#/$defs/HexColor"
        },
        "outlineWidth": {
          "type": "number",
          "minimum": 0,
          "maximum": 8
        },
        "shadow": {
          "type": "boolean"
        },
        "align": {
          "$ref": "#/$defs/VisualPatchAlign"
        }
      },
      "required": [
        "kind",
        "startMs",
        "endMs",
        "keyframes"
      ],
      "additionalProperties": false
    },
    "MixedConcatVisualPatches": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/MixedConcatVisualPatch"
      },
      "minItems": 1,
      "maxItems": 32,
      "description": "归一化移动柔化遮罩/无痕去水印遮罩(delogo_mask)/安全文字/图片贴片，先于字卡与字幕合成。"
    },
    "EditVisualPatch": {
      "type": "object",
      "properties": {
        "id": {
          "$ref": "#/$defs/Id"
        },
        "kind": {
          "$ref": "#/$defs/VisualPatchKind"
        },
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1799999
        },
        "endMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        },
        "keyframes": {
          "$ref": "#/$defs/VisualPatchKeyframes"
        },
        "opacity": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "blurStrength": {
          "type": "number",
          "minimum": 1,
          "maximum": 40
        },
        "backdropBlur": {
          "type": "number",
          "minimum": 0,
          "maximum": 40
        },
        "feather": {
          "type": "number",
          "minimum": 0,
          "maximum": 0.45
        },
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 80
        },
        "textColor": {
          "$ref": "#/$defs/HexColor"
        },
        "backgroundColor": {
          "$ref": "#/$defs/HexColor"
        },
        "backgroundOpacity": {
          "type": "number",
          "minimum": 0,
          "maximum": 1
        },
        "fontWeight": {
          "type": "string",
          "enum": [
            "regular",
            "bold"
          ]
        },
        "fitMode": {
          "$ref": "#/$defs/VisualPatchFitMode"
        },
        "source": {
          "$ref": "#/$defs/RevisionRef"
        },
        "sourceCrop": {
          "$ref": "#/$defs/NormalizedCropBox"
        },
        "trackRegion": {
          "type": "boolean"
        },
        "fontSize": {
          "type": "integer",
          "minimum": 12,
          "maximum": 120
        },
        "outlineColor": {
          "$ref": "#/$defs/HexColor"
        },
        "outlineWidth": {
          "type": "number",
          "minimum": 0,
          "maximum": 8
        },
        "shadow": {
          "type": "boolean"
        },
        "align": {
          "$ref": "#/$defs/VisualPatchAlign"
        }
      },
      "required": [
        "kind",
        "startMs",
        "endMs",
        "keyframes"
      ],
      "additionalProperties": false
    },
    "EditVisualPatches": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/EditVisualPatch"
      },
      "minItems": 1,
      "maxItems": 32,
      "description": "归一化移动贴片（含无痕去水印遮罩 delogo_mask）；image_patch 须引用本会话图片 source。"
    },
    "EditSegmentTransform": {
      "type": "object",
      "properties": {
        "startMs": {
          "type": "integer",
          "minimum": 0,
          "maximum": 1799999
        },
        "endMs": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1800000
        },
        "shotIndex": {
          "type": "integer",
          "minimum": 1,
          "maximum": 24
        },
        "segmentId": {
          "$ref": "#/$defs/Id"
        },
        "timeAnchors": {
          "anyOf": [
            {
              "$ref": "#/$defs/VisualTimeAnchors"
            },
            {
              "type": "null"
            }
          ]
        },
        "flipHorizontal": {
          "type": "boolean"
        },
        "fitMode": {
          "$ref": "#/$defs/RenderFitMode"
        },
        "framing": {
          "anyOf": [
            {
              "$ref": "#/$defs/FramingPreset"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "additionalProperties": false
    },
    "MixedConcatAudioProtection": {
      "type": "string",
      "enum": [
        "copy_if_compatible",
        "reencode"
      ]
    },
    "VisualPatchKind": {
      "type": "string",
      "enum": [
        "blur_mask",
        "delogo_mask",
        "text_patch",
        "image_patch"
      ]
    },
    "VisualPatchKeyframes": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/NormalizedTrackKeyframe"
      },
      "minItems": 1,
      "maxItems": 32
    },
    "VisualPatchAlign": {
      "type": "string",
      "enum": [
        "left",
        "center",
        "right"
      ]
    },
    "SubtitleWindows": {
      "type": "array",
      "items": {
        "$ref": "#/$defs/EditRange"
      },
      "minItems": 1,
      "maxItems": 12
    },
    "TextModelIdentity": {
      "type": "object",
      "properties": {
        "protocol": {
          "enum": [
            "openai",
            "openai-chat-completions",
            "anthropic-messages",
            "ark",
            "minimax",
            "wan",
            "colab",
            "flow-browser"
          ]
        },
        "baseUrl": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2048
        },
        "modelId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        }
      },
      "required": [
        "protocol",
        "baseUrl",
        "modelId"
      ],
      "additionalProperties": false
    },
    "TextModelCapacity": {
      "type": "object",
      "properties": {
        "reference": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 1
        },
        "source": {
          "enum": [
            "pi_catalog",
            "verified_spec",
            "compatibility",
            null
          ]
        },
        "account": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 1
        }
      },
      "required": [
        "reference",
        "source",
        "account"
      ],
      "additionalProperties": false
    },
    "TextModelThinking": {
      "type": "object",
      "properties": {
        "levels": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/ThinkingLevel"
          },
          "minItems": 1
        },
        "defaultLevel": {
          "$ref": "#/$defs/ThinkingLevel"
        }
      },
      "required": [
        "levels",
        "defaultLevel"
      ],
      "additionalProperties": false
    },
    "TextModelCapability": {
      "type": "object",
      "properties": {
        "contextWindow": {
          "$ref": "#/$defs/TextModelCapacity"
        },
        "maxOutput": {
          "$ref": "#/$defs/TextModelCapacity"
        },
        "thinking": {
          "anyOf": [
            {
              "$ref": "#/$defs/TextModelThinking"
            },
            {
              "type": "null"
            }
          ]
        },
        "thinkingSource": {
          "enum": [
            "pi_catalog",
            "verified_spec",
            "compatibility",
            null
          ]
        },
        "recommendation": {
          "type": "object",
          "properties": {
            "contextWindowTokens": {
              "type": [
                "integer",
                "null"
              ],
              "minimum": 1
            },
            "maxOutputTokens": {
              "type": [
                "integer",
                "null"
              ],
              "minimum": 1
            },
            "thinkingLevel": {
              "const": "default"
            }
          },
          "required": [
            "contextWindowTokens",
            "maxOutputTokens",
            "thinkingLevel"
          ],
          "additionalProperties": false
        },
        "unavailableReason": {
          "type": [
            "string",
            "null"
          ]
        },
        "requestOutputMinimum": {
          "type": [
            "integer",
            "null"
          ],
          "minimum": 1
        },
        "requestOutputUsesProviderDefault": {
          "type": "boolean"
        }
      },
      "required": [
        "contextWindow",
        "maxOutput",
        "thinking",
        "thinkingSource",
        "recommendation",
        "unavailableReason",
        "requestOutputMinimum",
        "requestOutputUsesProviderDefault"
      ],
      "additionalProperties": false
    },
    "TextModelExecution": {
      "type": "object",
      "properties": {
        "contextWindowTokens": {
          "type": "integer",
          "minimum": 1
        },
        "maxOutputTokens": {
          "type": "integer",
          "minimum": 1
        },
        "thinkingLevel": {
          "$ref": "#/$defs/ThinkingLevel"
        }
      },
      "required": [
        "contextWindowTokens",
        "maxOutputTokens",
        "thinkingLevel"
      ],
      "additionalProperties": false
    },
    "DomesticVideoPlatform": {
      "type": "string",
      "enum": [
        "douyin",
        "weixin_channels",
        "xiaohongshu",
        "bilibili",
        "kuaishou",
        "toutiao",
        "ixigua",
        "baijiahao",
        "penguin",
        "dayu",
        "taobao_guanghe",
        "alipay_life",
        "wechat_mp",
        "zhihu",
        "baidu_wenku",
        "weibo",
        "xiaoyuzhou",
        "ximalaya",
        "tme_podcast",
        "tomato_audio",
        "tencent_musician",
        "netease_creator",
        "douyin_musician"
      ]
    },
    "SocialPublishChannel": {
      "type": "string",
      "enum": [
        "browser_extension",
        "server_api",
        "podcast_rss"
      ]
    },
    "SocialPublishModality": {
      "type": "string",
      "enum": [
        "video",
        "image_set",
        "article",
        "music_release",
        "podcast_episode"
      ]
    },
    "SocialPublishAssetRole": {
      "type": "string",
      "enum": [
        "video",
        "poster",
        "image_item",
        "doc_file",
        "audio_master",
        "audio_inst",
        "lyrics_lrc",
        "inline_image"
      ]
    },
    "SocialPublishAsset": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "assetKey",
        "role",
        "ordinal",
        "url",
        "fileName",
        "mimeType",
        "sizeBytes"
      ],
      "properties": {
        "assetKey": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64,
          "pattern": "^[A-Za-z0-9:_-]+$"
        },
        "role": {
          "$ref": "#/$defs/SocialPublishAssetRole"
        },
        "ordinal": {
          "type": "integer",
          "minimum": 0,
          "maximum": 128
        },
        "url": {
          "type": "string",
          "minLength": 1,
          "maxLength": 512
        },
        "fileName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        },
        "mimeType": {
          "type": "string",
          "minLength": 1,
          "maxLength": 128
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 1,
          "maximum": 2147483648
        },
        "caption": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 500
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "SocialPublishMode": {
      "type": "string",
      "enum": [
        "prefill_review",
        "auto_submit"
      ]
    },
    "SocialPublishTicket": {
      "type": "string",
      "pattern": "^[A-Za-z0-9_-]{32,256}$"
    },
    "SocialPublishPlatformCopy": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "platform",
        "enabled",
        "title",
        "description",
        "tags",
        "declareOriginal",
        "bilibiliTid",
        "posterAtMs"
      ],
      "properties": {
        "platform": {
          "$ref": "#/$defs/DomesticVideoPlatform"
        },
        "enabled": {
          "type": "boolean"
        },
        "title": {
          "type": "string",
          "minLength": 0,
          "maxLength": 120
        },
        "description": {
          "type": "string",
          "minLength": 0,
          "maxLength": 10000
        },
        "tags": {
          "type": "array",
          "maxItems": 10,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 24,
            "pattern": "^[^#\\s][^#\\r\\n]{0,23}$"
          }
        },
        "declareOriginal": {
          "type": "boolean"
        },
        "bilibiliTid": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 9999
            },
            {
              "type": "null"
            }
          ]
        },
        "posterAtMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 86399999
            },
            {
              "type": "null"
            }
          ]
        },
        "selectedImageIndices": {
          "type": "array",
          "minItems": 1,
          "maxItems": 35,
          "items": {
            "type": "integer",
            "minimum": 0,
            "maximum": 34
          }
        },
        "imageCaptions": {
          "type": "array",
          "maxItems": 35,
          "items": {
            "type": "string",
            "maxLength": 300
          }
        },
        "alternateTitles": {
          "type": "array",
          "maxItems": 5,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 120,
            "pattern": "^[^\\r\\n]+$"
          }
        },
        "geoSummaryLead": {
          "type": "boolean"
        }
      }
    },
    "SocialPublishDraft": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "artifactId",
        "revisionId",
        "revisionNumber",
        "videoTitle",
        "blobId",
        "mimeType",
        "sizeBytes",
        "durationMs",
        "width",
        "height",
        "finalized",
        "mode",
        "scheduledPublishAt",
        "platforms",
        "updatedAt"
      ],
      "properties": {
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "revisionNumber": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "videoTitle": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "blobId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "mimeType": {
          "anyOf": [
            {
              "type": "string",
              "pattern": "^video/[a-z0-9.+-]+$"
            },
            {
              "type": "string",
              "pattern": "^image/[a-z0-9.+-]+$"
            },
            {
              "type": "string",
              "pattern": "^audio/[a-z0-9.+-]+$"
            },
            {
              "type": "string",
              "enum": [
                "text/markdown",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "application/pdf"
              ]
            }
          ]
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "durationMs": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 0,
              "maximum": 86400000
            },
            {
              "type": "null"
            }
          ]
        },
        "width": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 16384
            },
            {
              "type": "null"
            }
          ]
        },
        "height": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 16384
            },
            {
              "type": "null"
            }
          ]
        },
        "finalized": {
          "type": "boolean"
        },
        "mode": {
          "$ref": "#/$defs/SocialPublishMode"
        },
        "scheduledPublishAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        },
        "platforms": {
          "type": "array",
          "minItems": 1,
          "maxItems": 25,
          "items": {
            "$ref": "#/$defs/SocialPublishPlatformCopy"
          }
        },
        "modality": {
          "$ref": "#/$defs/SocialPublishModality"
        },
        "imageItems": {
          "type": "array",
          "minItems": 1,
          "maxItems": 35,
          "items": {
            "$ref": "#/$defs/ImageSetItem"
          }
        },
        "audioRelease": {
          "$ref": "#/$defs/SocialPublishAudioReleaseConfig"
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        }
      }
    },
    "SocialPublishDispatchTargetStatus": {
      "type": "string",
      "enum": [
        "pending",
        "opened",
        "uploading",
        "prefilled",
        "submitted",
        "failed"
      ]
    },
    "SocialPublishDispatchTarget": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "platform",
        "creatorUploadUrl",
        "title",
        "description",
        "tags",
        "declareOriginal",
        "bilibiliTid",
        "posterUrl",
        "status",
        "note",
        "updatedAt"
      ],
      "properties": {
        "platform": {
          "$ref": "#/$defs/DomesticVideoPlatform"
        },
        "creatorUploadUrl": {
          "type": "string",
          "minLength": 1,
          "maxLength": 512
        },
        "title": {
          "type": "string",
          "minLength": 0,
          "maxLength": 120
        },
        "description": {
          "type": "string",
          "minLength": 0,
          "maxLength": 10000
        },
        "tags": {
          "type": "array",
          "maxItems": 10,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 24,
            "pattern": "^[^#\\s][^#\\r\\n]{0,23}$"
          }
        },
        "declareOriginal": {
          "type": "boolean"
        },
        "bilibiliTid": {
          "anyOf": [
            {
              "type": "integer",
              "minimum": 1,
              "maximum": 9999
            },
            {
              "type": "null"
            }
          ]
        },
        "posterUrl": {
          "type": "string",
          "minLength": 0,
          "maxLength": 1024
        },
        "status": {
          "$ref": "#/$defs/SocialPublishDispatchTargetStatus"
        },
        "note": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 500
            },
            {
              "type": "null"
            }
          ]
        },
        "updatedAt": {
          "$ref": "#/$defs/Time"
        },
        "customPoster": {
          "type": "boolean",
          "description": "是否显式指定了自定义封面关键帧时刻（posterAtMs !== null）；false 时扩展优先保留平台原生智能默认封面。"
        },
        "channel": {
          "$ref": "#/$defs/SocialPublishChannel"
        },
        "externalDraftId": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 256
            },
            {
              "type": "null"
            }
          ]
        },
        "articleMarkdown": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 200000
            },
            {
              "type": "null"
            }
          ]
        },
        "doubleHashTag": {
          "type": "boolean"
        },
        "targetAssetKeys": {
          "type": "array",
          "maxItems": 80,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[A-Za-z0-9:_-]+$"
          }
        },
        "alternateTitles": {
          "type": "array",
          "maxItems": 5,
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 120,
            "pattern": "^[^\\r\\n]+$"
          }
        },
        "articleRich": {
          "$ref": "#/$defs/SocialPublishArticleRichPayload"
        },
        "rssFeedUrl": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 1024
            },
            {
              "type": "null"
            }
          ]
        },
        "musicMetadata": {
          "$ref": "#/$defs/SocialPublishMusicMetadata"
        }
      }
    },
    "SocialPublishDispatch": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "dispatchId",
        "artifactId",
        "revisionId",
        "mode",
        "scheduledPublishAt",
        "videoUrl",
        "videoFileName",
        "mimeType",
        "sizeBytes",
        "ticketExpiresAt",
        "targets",
        "createdAt"
      ],
      "properties": {
        "dispatchId": {
          "$ref": "#/$defs/Id"
        },
        "artifactId": {
          "$ref": "#/$defs/Id"
        },
        "revisionId": {
          "$ref": "#/$defs/Id"
        },
        "mode": {
          "$ref": "#/$defs/SocialPublishMode"
        },
        "scheduledPublishAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        },
        "videoUrl": {
          "type": "string",
          "minLength": 0,
          "maxLength": 1024
        },
        "videoFileName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 200
        },
        "mimeType": {
          "anyOf": [
            {
              "type": "string",
              "pattern": "^video/[a-z0-9.+-]+$"
            },
            {
              "type": "string",
              "pattern": "^image/[a-z0-9.+-]+$"
            },
            {
              "type": "string",
              "pattern": "^audio/[a-z0-9.+-]+$"
            },
            {
              "type": "string",
              "enum": [
                "text/markdown",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "application/pdf"
              ]
            }
          ]
        },
        "sizeBytes": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991
        },
        "ticketExpiresAt": {
          "$ref": "#/$defs/Time"
        },
        "targets": {
          "type": "array",
          "minItems": 1,
          "maxItems": 25,
          "items": {
            "$ref": "#/$defs/SocialPublishDispatchTarget"
          }
        },
        "modality": {
          "$ref": "#/$defs/SocialPublishModality"
        },
        "dispatchTicketUrl": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1024
        },
        "receiptsTicketUrl": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1024
        },
        "assets": {
          "type": "array",
          "maxItems": 80,
          "items": {
            "$ref": "#/$defs/SocialPublishAsset"
          }
        },
        "createdAt": {
          "$ref": "#/$defs/Time"
        }
      }
    },
    "SocialPublishView": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "draft",
        "recentDispatches"
      ],
      "properties": {
        "draft": {
          "$ref": "#/$defs/SocialPublishDraft"
        },
        "recentDispatches": {
          "type": "array",
          "maxItems": 10,
          "items": {
            "$ref": "#/$defs/SocialPublishDispatch"
          }
        }
      }
    },
    "SocialPublishTicketDispatchResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "dispatch"
      ],
      "properties": {
        "dispatch": {
          "$ref": "#/$defs/SocialPublishDispatch"
        }
      }
    },
    "SaveSocialPublishDraftInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "commandId",
        "mode",
        "scheduledPublishAt",
        "platforms"
      ],
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "mode": {
          "$ref": "#/$defs/SocialPublishMode"
        },
        "scheduledPublishAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        },
        "platforms": {
          "type": "array",
          "minItems": 1,
          "maxItems": 25,
          "items": {
            "$ref": "#/$defs/SocialPublishPlatformCopy"
          }
        },
        "resetToGenerated": {
          "type": "boolean"
        },
        "modality": {
          "$ref": "#/$defs/SocialPublishModality"
        },
        "audioRelease": {
          "$ref": "#/$defs/SocialPublishAudioReleaseConfig"
        }
      }
    },
    "CreateSocialPublishDispatchInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "commandId",
        "confirmExternalPublish",
        "mode",
        "scheduledPublishAt",
        "platforms"
      ],
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "confirmExternalPublish": {
          "type": "boolean",
          "const": true
        },
        "mode": {
          "$ref": "#/$defs/SocialPublishMode"
        },
        "scheduledPublishAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        },
        "platforms": {
          "type": "array",
          "minItems": 1,
          "maxItems": 25,
          "items": {
            "$ref": "#/$defs/SocialPublishPlatformCopy"
          }
        },
        "modality": {
          "$ref": "#/$defs/SocialPublishModality"
        },
        "audioRelease": {
          "$ref": "#/$defs/SocialPublishAudioReleaseConfig"
        }
      }
    },
    "UpdateSocialPublishReceiptInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "commandId",
        "platform",
        "status",
        "note"
      ],
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "platform": {
          "$ref": "#/$defs/DomesticVideoPlatform"
        },
        "status": {
          "$ref": "#/$defs/SocialPublishDispatchTargetStatus"
        },
        "note": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 500
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "WechatMpConnectionView": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "configured",
        "appId",
        "defaultAuthor",
        "egressIpHint",
        "updatedAt"
      ],
      "properties": {
        "configured": {
          "type": "boolean"
        },
        "appId": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 64
            },
            {
              "type": "null"
            }
          ]
        },
        "defaultAuthor": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 16
            },
            {
              "type": "null"
            }
          ]
        },
        "egressIpHint": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 128
            },
            {
              "type": "null"
            }
          ]
        },
        "updatedAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "SaveWechatMpConnectionInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "commandId",
        "appId"
      ],
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "appId": {
          "type": "string",
          "minLength": 4,
          "maxLength": 64,
          "pattern": "^[A-Za-z0-9_-]{4,64}$"
        },
        "appSecret": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 8,
              "maxLength": 128
            },
            {
              "type": "null"
            }
          ]
        },
        "defaultAuthor": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 16
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "DeleteWechatMpConnectionInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "commandId"
      ],
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        }
      }
    },
    "SocialPublishAudioReleaseConfig": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "coverArtifactId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "coverRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "instrumentalArtifactId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "instrumentalRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "lyricsArtifactId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "lyricsRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "lyricsText": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 20000
            },
            {
              "type": "null"
            }
          ]
        },
        "lyricist": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        },
        "composer": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        },
        "arranger": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        },
        "singer": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        },
        "genre": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 40
            },
            {
              "type": "null"
            }
          ]
        },
        "isInstrumental": {
          "type": "boolean"
        },
        "isAiGenerated": {
          "type": "boolean"
        }
      }
    },
    "SocialPublishMusicMetadata": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "lyricist": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        },
        "composer": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        },
        "arranger": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        },
        "singer": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 80
            },
            {
              "type": "null"
            }
          ]
        },
        "genre": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 40
            },
            {
              "type": "null"
            }
          ]
        },
        "isInstrumental": {
          "type": "boolean"
        },
        "isAiGenerated": {
          "type": "boolean"
        },
        "lyricsText": {
          "anyOf": [
            {
              "type": "string",
              "maxLength": 20000
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "PodcastShowView": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "configured",
        "showId",
        "title",
        "subtitle",
        "description",
        "authorName",
        "ownerEmail",
        "category",
        "language",
        "coverArtifactId",
        "coverRevisionId",
        "feedUrl",
        "episodeCount",
        "updatedAt"
      ],
      "properties": {
        "configured": {
          "type": "boolean"
        },
        "showId": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 64
            },
            {
              "type": "null"
            }
          ]
        },
        "title": {
          "type": "string",
          "maxLength": 120
        },
        "subtitle": {
          "type": "string",
          "maxLength": 200
        },
        "description": {
          "type": "string",
          "maxLength": 4000
        },
        "authorName": {
          "type": "string",
          "maxLength": 80
        },
        "ownerEmail": {
          "type": "string",
          "maxLength": 160
        },
        "category": {
          "type": "string",
          "maxLength": 80
        },
        "language": {
          "type": "string",
          "maxLength": 16
        },
        "coverArtifactId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "coverRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "feedUrl": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 1,
              "maxLength": 1024
            },
            {
              "type": "null"
            }
          ]
        },
        "episodeCount": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000
        },
        "updatedAt": {
          "anyOf": [
            {
              "$ref": "#/$defs/Time"
            },
            {
              "type": "null"
            }
          ]
        }
      }
    },
    "SavePodcastShowInput": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "commandId",
        "title",
        "description",
        "authorName"
      ],
      "properties": {
        "commandId": {
          "$ref": "#/$defs/Id"
        },
        "title": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "subtitle": {
          "type": "string",
          "minLength": 0,
          "maxLength": 200
        },
        "description": {
          "type": "string",
          "minLength": 1,
          "maxLength": 4000
        },
        "authorName": {
          "type": "string",
          "minLength": 1,
          "maxLength": 80
        },
        "ownerEmail": {
          "type": "string",
          "minLength": 0,
          "maxLength": 160
        },
        "category": {
          "type": "string",
          "minLength": 1,
          "maxLength": 80
        },
        "language": {
          "type": "string",
          "minLength": 2,
          "maxLength": 16
        },
        "coverArtifactId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "coverRevisionId": {
          "anyOf": [
            {
              "$ref": "#/$defs/Id"
            },
            {
              "type": "null"
            }
          ]
        },
        "rotateFeedToken": {
          "type": "boolean"
        }
      }
    },
    "SocialPublishArticleSanitizedCounts": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "externalLinks",
        "bareUrls",
        "leadGenPhrases"
      ],
      "properties": {
        "externalLinks": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000
        },
        "bareUrls": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000
        },
        "leadGenPhrases": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000
        }
      }
    },
    "SocialPublishArticleSegment": {
      "anyOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "html"
          ],
          "properties": {
            "kind": {
              "type": "string",
              "const": "html"
            },
            "html": {
              "type": "string",
              "minLength": 1,
              "maxLength": 200000
            },
            "plainText": {
              "type": "string",
              "minLength": 0,
              "maxLength": 200000
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "slotKey",
            "assetKey",
            "ordinal",
            "caption"
          ],
          "properties": {
            "kind": {
              "type": "string",
              "const": "image"
            },
            "slotKey": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64,
              "pattern": "^[A-Za-z0-9_-]+$"
            },
            "assetKey": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64,
              "pattern": "^[A-Za-z0-9:_-]+$"
            },
            "ordinal": {
              "type": "integer",
              "minimum": 0,
              "maximum": 63
            },
            "caption": {
              "anyOf": [
                {
                  "type": "string",
                  "minLength": 0,
                  "maxLength": 500
                },
                {
                  "type": "null"
                }
              ]
            },
            "alt": {
              "anyOf": [
                {
                  "type": "string",
                  "minLength": 0,
                  "maxLength": 300
                },
                {
                  "type": "null"
                }
              ]
            }
          }
        }
      ]
    },
    "SocialPublishArticleRichPayload": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "fullHtml",
        "plainText",
        "summaryLead",
        "segments",
        "sanitizedCounts"
      ],
      "properties": {
        "fullHtml": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300000
        },
        "plainText": {
          "type": "string",
          "minLength": 0,
          "maxLength": 200000
        },
        "summaryLead": {
          "anyOf": [
            {
              "type": "string",
              "minLength": 0,
              "maxLength": 1000
            },
            {
              "type": "null"
            }
          ]
        },
        "segments": {
          "type": "array",
          "minItems": 1,
          "maxItems": 160,
          "items": {
            "$ref": "#/$defs/SocialPublishArticleSegment"
          }
        },
        "sanitizedCounts": {
          "$ref": "#/$defs/SocialPublishArticleSanitizedCounts"
        }
      }
    }
  }
};
export default contractsSchema;
