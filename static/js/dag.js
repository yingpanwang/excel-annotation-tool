/**
 * Excel标注处理工具 — DAG 编辑器核心逻辑
 *
 * 功能：拖拽操作节点到画布，连线构建处理流水线，配置节点参数，执行并查看结果
 * 依赖：jQuery, jsPlumb 2.x, Bootstrap 5
 */
/* global jsPlumb, $, bootstrap */

// ===================================================================
// 状态管理
// ===================================================================
const DAG = {
    instance: null,           // jsPlumb 实例
    nodes: new Map(),         // id → { el, type, config, ... }
    edges: [],                // [ { sourceId, targetId } ]
    selectedNodeId: null,     // 当前选中的节点 id
    nodeCounter: 0,           // 自增节点计数器
    sessionId: null,          // 后端 session
    uploadedFiles: [],        // 已上传的文件信息
    resultData: null,         // 处理结果
    codeData: null,           // 生成的代码
    mainFile: null,           // 当前主文件
};

// 操作类型元数据（与后端 /get_operations 保持一致）
const OPERATION_META = {
    rename_column:   { name: '重命名列',       color: '#cfe2ff' },
    delete_column:   { name: '删除列',         color: '#f8d7da' },
    filter_rows:     { name: '过滤行',         color: '#fff3cd' },
    calculate_column:{ name: '计算新列',       color: '#d1e7dd' },
    modify_column:   { name: '修改列值',       color: '#f0e6d3' },
    merge_files:     { name: '合并文件',       color: '#e2d9f3' },
    group_by:        { name: '分组聚合',       color: '#cce5ff' },
    regression:      { name: '回归预测',       color: '#fce4ec' },
    kmeans_cluster:  { name: '聚类分析',       color: '#e8f5e9' },
    map_values:      { name: '列值映射',       color: '#ffe5cc' },
};

// 记录拖拽起始位置
let _dragStartInfo = null;

// ===================================================================
// 初始化
// ===================================================================
$(document).ready(function() {
    initJsPlumb();
    bindPaletteDrag();
    bindCanvasEvents();
    bindToolbarButtons();
    bindModalEvents();
    bindConfigEvents();
    loadRecentFiles();
    DAG.sessionId = generateSessionId();
    updateStatus('就绪');
});

function initJsPlumb() {
    DAG.instance = jsPlumb.getInstance({
        Container: 'dag-canvas',
        Connector: ['Bezier', { curviness: 60 }],
        Endpoint: ['Dot', { radius: 5 }],
        PaintStyle: { stroke: '#6c757d', strokeWidth: 2 },
        HoverPaintStyle: { stroke: '#0d6efd', strokeWidth: 3 },
        ConnectionOverlays: [
            ['Label', {
                label: '✕',
                location: 0.5,
                cssClass: 'jtk-overlay',
                events: {
                    click: function(overlay, evt) {
                        const conn = overlay.component;
                        deleteConnection(conn);
                    }
                }
            }]
        ],
        DragOptions: { cursor: 'move', zIndex: 100 },
    });

    // 连接前验证
    DAG.instance.bind('beforeDrop', function(info) {
        return validateConnection(info.sourceId, info.targetId);
    });

    DAG.instance.bind('connection', function(info) {
        const sourceId = info.sourceId;
        const targetId = info.targetId;
        // 记录边
        addEdgeRecord(sourceId, targetId);
        updateStats();
        updateStatus('已连接: ' + getNodeTitle(sourceId) + ' → ' + getNodeTitle(targetId));
        // 自动选中目标节点
        selectNode(targetId);
    });

    DAG.instance.bind('connectionDetached', function(info) {
        removeEdgeRecord(info.sourceId, info.targetId);
        updateStats();
    });
}

// ===================================================================
// 画布拖拽 — 从操作池拖到画布创建节点
// ===================================================================
function bindPaletteDrag() {
    $('.palette-item').on('dragstart', function(e) {
        const opType = $(this).data('optype');
        e.originalEvent.dataTransfer.setData('text/plain', opType);
        e.originalEvent.dataTransfer.effectAllowed = 'copy';

        // 创建拖拽克隆
        const clone = $('<div class="palette-drag-clone">' + getOpDisplayName(opType) + '</div>');
        $('body').append(clone);
        _dragStartInfo = { clone: clone, opType: opType };
    });

    $('.palette-item').on('dragend', function() {
        if (_dragStartInfo && _dragStartInfo.clone) {
            _dragStartInfo.clone.remove();
        }
        _dragStartInfo = null;
    });
}

function bindCanvasEvents() {
    const canvas = document.getElementById('dag-canvas');
    if (!canvas) return;

    // 在 document 层级处理拖放（绕过 jsPlumb 的容器事件拦截）
    $(document).on('dragover', function(e) {
        // 检查鼠标是否在画布区域内
        const cr = canvas.getBoundingClientRect();
        const over = e.clientX >= cr.left && e.clientX <= cr.right &&
                     e.clientY >= cr.top  && e.clientY <= cr.bottom;
        if (over) {
            e.preventDefault();
            if (e.originalEvent && e.originalEvent.dataTransfer) {
                e.originalEvent.dataTransfer.dropEffect = 'copy';
            }
            canvas.classList.add('drag-over');
        } else {
            canvas.classList.remove('drag-over');
        }
        // 移动克隆预览
        if (_dragStartInfo && _dragStartInfo.clone) {
            _dragStartInfo.clone.css({
                left: (e.clientX - 40) + 'px',
                top:  (e.clientY - 15) + 'px',
            });
        }
    });

    $(document).on('dragleave', function() {
        canvas.classList.remove('drag-over');
    });

    $(document).on('drop', function(e) {
        canvas.classList.remove('drag-over');

        // 确认在画布区域内
        const cr = canvas.getBoundingClientRect();
        const over = e.clientX >= cr.left && e.clientX <= cr.right &&
                     e.clientY >= cr.top  && e.clientY <= cr.bottom;
        if (!over) return;

        e.preventDefault();
        const dt = e.originalEvent && e.originalEvent.dataTransfer;
        if (!dt) return;
        const opType = dt.getData('text/plain');
        if (!opType) return;

        const x = e.clientX - cr.left - 90;
        const y = e.clientY - cr.top  - 25;
        createNode(opType, Math.max(20, x), Math.max(20, y));
    });
}

// ===================================================================
// 节点创建与管理
// ===================================================================
function createNode(opType, x, y) {
    const id = 'node-' + (++DAG.nodeCounter);
    const meta = OPERATION_META[opType] || { name: opType, color: '#f8f9fa' };
    const isFileSource = opType === 'file_source';
    const isOutput = opType === 'output';

    // 限制：只能有一个文件源和一个输出
    if (isFileSource && hasFileSource()) {
        showNotify('已经有一个文件源节点了', 'warning');
        return null;
    }
    if (isOutput && hasOutputNode()) {
        showNotify('已经有一个结果输出节点了', 'warning');
        return null;
    }

    // 创建 DOM
    let nodeClass = 'dag-node';
    if (isFileSource) nodeClass += ' file-source';
    if (isOutput) nodeClass += ' node-output';

    const displayName = isFileSource ? '📄 文件源' : (isOutput ? '📥 结果输出' : meta.name);
    const nodeHtml = `
        <div id="${id}" class="${nodeClass}" style="left:${x}px;top:${y}px;">
            <div class="node-header">
                <span>${displayName}</span>
                <button class="node-delete" title="删除节点">×</button>
            </div>
            <div class="node-body">
                <div class="node-desc" id="${id}-desc">${isFileSource ? '点击配置上传文件' : (isOutput ? '流水线终点' : '点击配置')}</div>
                <div class="node-status-badge badge-unconfigured" id="${id}-badge">未配置</div>
            </div>
        </div>`;

    $('#dag-canvas').append(nodeHtml);
    const el = $('#' + id);

    // 添加端点
    if (!isFileSource) {
        DAG.instance.addEndpoint(id, {
            anchor: 'Top',
            endpoint: ['Dot', { radius: 6, cssClass: 'ep-target' }],
            isTarget: true,
            maxConnections: 1,
        });
    }
    if (!isOutput) {
        DAG.instance.addEndpoint(id, {
            anchor: 'Bottom',
            endpoint: ['Dot', { radius: 6, cssClass: 'ep-source' }],
            isSource: true,
            maxConnections: 1,
            connector: ['Bezier', { curviness: 60 }],
        });
    }

    // 使节点可拖拽
    DAG.instance.draggable(id, {
        grid: [10, 10],
        stop: function() {
            DAG.instance.repaintEverything();
        }
    });

    // 记录节点数据
    const nodeData = {
        id: id,
        type: opType,
        el: el,
        config: getDefaultConfig(opType),
        configured: false,
    };
    DAG.nodes.set(id, nodeData);

    // 事件绑定
    el.on('click', function(evt) {
        if ($(evt.target).closest('.node-delete').length) return;
        selectNode(id);
    });

    el.find('.node-delete').on('click', function() {
        deleteNode(id);
    });

    // 如果鼠标在拖拽后松开时落在节点自身上，jsPlumb已经处理了拖拽
    // 文件源自动打开上传弹窗
    if (isFileSource) {
        el.on('dblclick', function() {
            showUploadModal(id);
        });
        // 自动触发上传
        setTimeout(function() {
            selectNode(id);
            showUploadModal(id);
        }, 300);
    }

    // 清除占位文字
    $('.canvas-placeholder').hide();

    // 更新统计
    updateStats();
    updateStatus('已添加: ' + displayName);

    // 选中新节点
    selectNode(id);

    DAG.instance.repaintEverything();
    return id;
}

function getDefaultConfig(opType) {
    switch (opType) {
        case 'file_source': return {};
        case 'output': return {};
        case 'rename_column': return { column: '', new_name: '' };
        case 'delete_column': return { columns: [] };
        case 'filter_rows': return { column: '', condition: '>', value: '' };
        case 'calculate_column': return { new_column: '', calc_type: 'formula', formula: '', function: 'sum', target_column: '' };
        case 'modify_column': return { column: '', modify_type: 'replace', find: '', replace: '', function: 'upper', cond_column: '', cond_expr: '', cond_value: '' };
        case 'merge_files': return { second_file: '', merge_type: 'inner', merge_column: '' };
        case 'group_by': return { group_columns: [], agg_config: [] };
        case 'regression': return { feature_columns: [], target_column: '', pred_column: '', show_info: true };
        case 'kmeans_cluster': return { feature_columns: [], n_clusters: 3, label_column: '聚类标签', custom_labels: '' };
        case 'map_values': return { column: '', kv_pairs: [] };
        default: return {};
    }
}

function deleteNode(id) {
    const node = DAG.nodes.get(id);
    if (!node) return;

    // 从 jsPlumb 断开所有连接
    DAG.instance.deleteConnectionsForElement(id);
    DAG.instance.remove(id);

    // 从边记录中移除
    DAG.edges = DAG.edges.filter(function(e) { return e.sourceId !== id && e.targetId !== id; });

    // 从节点记录中移除
    DAG.nodes.delete(id);

    // 如果选中的是被删除的节点，清除选中
    if (DAG.selectedNodeId === id) {
        DAG.selectedNodeId = null;
        showConfigPlaceholder();
    }

    // 移除 DOM
    $('#' + id).remove();

    updateStats();
    updateStatus('已删除节点');

    // 如果画布为空，显示占位文字
    if (DAG.nodes.size === 0) {
        $('.canvas-placeholder').show();
    }
}

function selectNode(id) {
    // 取消旧选中
    if (DAG.selectedNodeId) {
        $('#' + DAG.selectedNodeId).removeClass('selected');
    }

    DAG.selectedNodeId = id;
    const node = DAG.nodes.get(id);
    if (!node) {
        showConfigPlaceholder();
        return;
    }

    $('#' + id).addClass('selected');
    // 只在切换了不同节点时才重新渲染配置面板
    if (DAG._lastRenderedNodeId !== id) {
        DAG._lastRenderedNodeId = id;
        showNodeConfig(id);
    }
}

// ===================================================================
// 连线验证
// ===================================================================
function validateConnection(sourceId, targetId) {
    // 不能连到自己
    if (sourceId === targetId) {
        showNotify('不能连接到自身', 'warning');
        return false;
    }

    const sourceNode = DAG.nodes.get(sourceId);
    const targetNode = DAG.nodes.get(targetId);
    if (!sourceNode || !targetNode) return false;

    // 输出节点不能作为源
    if (sourceNode.type === 'output') {
        showNotify('输出节点不能再连接下游', 'warning');
        return false;
    }

    // 文件源只能作为源
    if (targetNode.type === 'file_source') {
        showNotify('文件源节点不能作为目标', 'warning');
        return false;
    }

    // 检查目标是否已有输入连接
    const existingInput = DAG.edges.find(function(e) { return e.targetId === targetId; });
    if (existingInput) {
        showNotify('该节点已有输入连接，请先断开现有连接', 'warning');
        return false;
    }

    // 检查源是否已有输出连接
    const existingOutput = DAG.edges.find(function(e) { return e.sourceId === sourceId; });
    if (existingOutput) {
        showNotify('该节点已有输出连接，请先断开现有连接', 'warning');
        return false;
    }

    // 检查是否会形成环（DFS）
    if (wouldCreateCycle(sourceId, targetId)) {
        showNotify('连接会导致循环依赖，请重新选择', 'warning');
        return false;
    }

    return true;
}

function wouldCreateCycle(fromId, toId) {
    // 从 toId 开始 DFS，看是否能到达 fromId
    const visited = new Set();
    const queue = [toId];
    while (queue.length > 0) {
        const current = queue.shift();
        if (current === fromId) return true;
        if (visited.has(current)) continue;
        visited.add(current);
        // 找出所有从 current 出发的边
        DAG.edges.forEach(function(e) {
            if (e.sourceId === current) queue.push(e.targetId);
        });
    }
    return false;
}

function addEdgeRecord(sourceId, targetId) {
    DAG.edges.push({ sourceId: sourceId, targetId: targetId });
}

function removeEdgeRecord(sourceId, targetId) {
    DAG.edges = DAG.edges.filter(function(e) {
        return !(e.sourceId === sourceId && e.targetId === targetId);
    });
}

function deleteConnection(conn) {
    DAG.instance.deleteConnection(conn);
    // 事件 connectionDetached 会自动触发 removeEdgeRecord
}

// ===================================================================
// 配置面板
// ===================================================================
function showConfigPlaceholder() {
    $('#config-placeholder').show();
    $('#config-content').hide();
}

function showNodeConfig(id) {
    const node = DAG.nodes.get(id);
    if (!node) return;

    $('#config-placeholder').hide();
    $('#config-content').show();

    const meta = OPERATION_META[node.type] || { name: node.type };
    const title = node.type === 'file_source' ? '📄 文件源配置' :
                  (node.type === 'output' ? '📥 结果输出' : '✏️ ' + meta.name);
    $('#config-title').text(title);
    $('#config-body').empty();

    // 根据节点类型渲染配置表单
    switch (node.type) {
        case 'file_source':    renderFileSourceConfig(node); break;
        case 'output':         renderOutputConfig(node); break;
        case 'rename_column':  renderRenameConfig(node); break;
        case 'delete_column':  renderDeleteConfig(node); break;
        case 'filter_rows':    renderFilterConfig(node); break;
        case 'calculate_column': renderCalculateConfig(node); break;
        case 'modify_column':  renderModifyConfig(node); break;
        case 'merge_files':    renderMergeConfig(node); break;
        case 'group_by':       renderGroupByConfig(node); break;
        case 'regression':     renderRegressionConfig(node); break;
        case 'kmeans_cluster': renderKmeansConfig(node); break;
    }

    // 配置变更事件委托 — change 事件（失焦时保存）
    $('#config-body').off('change.config').on('change.config', 'input,select,textarea', function() {
        collectConfigFromForm(id);
    });

    // 删除按钮
    $('#btn-delete-node').off('click').on('click', function() {
        deleteNode(id);
    });
}

// ---- 收集表单数据到节点配置 ----
function collectConfigFromForm(id) {
    const node = DAG.nodes.get(id);
    if (!node) return;

    switch (node.type) {
        case 'file_source':
            // 文件源配置由上传弹窗管理
            break;
        case 'output':
            node.configured = true;
            break;
        case 'rename_column':
            node.config.column = $('#cfg-column').val() || '';
            node.config.new_name = $('#cfg-new-name').val() || '';
            node.configured = !!(node.config.column && node.config.new_name);
            break;
        case 'delete_column':
            node.config.columns = $('#cfg-columns').val() || [];
            node.configured = node.config.columns.length > 0;
            break;
        case 'filter_rows':
            node.config.column = $('#cfg-column').val() || '';
            node.config.condition = $('#cfg-condition').val() || '>';
            node.config.value = $('#cfg-value').val() || '';
            node.configured = !!(node.config.column && node.config.value);
            break;
        case 'calculate_column':
            node.config.new_column = $('#cfg-new-column').val() || '';
            node.config.calc_type = $('#cfg-calc-type').val() || 'formula';
            node.config.formula = $('#cfg-formula').val() || '';
            node.config.function = $('#cfg-function').val() || 'sum';
            node.config.target_column = $('#cfg-target-column').val() || '';
            node.configured = !!(node.config.new_column);
            break;
        case 'modify_column':
            node.config.column = $('#cfg-column').val() || '';
            node.config.modify_type = $('#cfg-modify-type').val() || 'replace';
            node.config.find = $('#cfg-find').val() || '';
            node.config.replace = $('#cfg-replace').val() || '';
            node.config.function = $('#cfg-function').val() || 'upper';
            node.config.cond_column = $('#cfg-cond-column').val() || '';
            node.config.cond_expr = $('#cfg-cond-expr').val() || '';
            node.config.cond_value = $('#cfg-cond-value').val() || '';
            node.configured = !!(node.config.column);
            break;
        case 'merge_files':
            node.config.second_file = $('#cfg-second-file').val() || '';
            node.config.merge_type = $('#cfg-merge-type').val() || 'inner';
            node.config.merge_column = $('#cfg-merge-column').val() || '';
            node.configured = !!(node.config.second_file && node.config.merge_column);
            break;
        case 'group_by':
            node.config.group_columns = $('#cfg-group-columns').val() || [];
            // agg_config 已由 addAggRow 管理，从隐藏的 agg-data 收集
            collectAggConfig(node);
            node.configured = node.config.group_columns.length > 0;
            break;
        case 'regression':
            node.config.feature_columns = $('#cfg-feature-columns').val() || [];
            node.config.target_column = $('#cfg-target-column').val() || '';
            node.config.pred_column = $('#cfg-pred-column').val() || '';
            node.config.show_info = $('#cfg-show-info').is(':checked');
            node.configured = !!(node.config.feature_columns.length > 0 && node.config.target_column);
            break;
        case 'kmeans_cluster':
            node.config.feature_columns = $('#cfg-feature-columns').val() || [];
            node.config.n_clusters = parseInt($('#cfg-n-clusters').val()) || 3;
            node.config.label_column = $('#cfg-label-column').val() || '聚类标签';
            node.config.custom_labels = $('#cfg-custom-labels').val() || '';
            node.configured = node.config.feature_columns.length > 0;
            break;
        case 'map_values':
            node.config.column = $('#cfg-column').val() || '';
            node.config.kv_pairs = collectKVPairs();
            node.configured = !!(node.config.column && node.config.kv_pairs.length > 0);
            break;
    }

    updateNodeBadge(id);
}

function updateNodeBadge(id) {
    const node = DAG.nodes.get(id);
    if (!node) return;
    const badge = $('#' + id + '-badge');
    const desc = $('#' + id + '-desc');
    if (node.configured) {
        badge.removeClass('badge-unconfigured').addClass('badge-configured').text('已配置');
        if (node.type !== 'file_source' && node.type !== 'output') {
            desc.text(getNodeSummary(node));
        }
    } else {
        badge.removeClass('badge-configured').addClass('badge-unconfigured').text('未配置');
    }
}

function getNodeSummary(node) {
    const config = node.config;
    switch (node.type) {
        case 'rename_column':      return '重命名: ' + config.column + ' → ' + config.new_name;
        case 'delete_column':      return '删除: ' + (Array.isArray(config.columns) ? config.columns.join(', ') : '');
        case 'filter_rows':        return '过滤: ' + config.column + ' ' + config.condition + ' ' + config.value;
        case 'calculate_column':   return '新增: ' + config.new_column;
        case 'modify_column':      return '修改: ' + config.column + ' (' + config.modify_type + ')';
        case 'merge_files':        return '合并: ' + (config.second_file || '');
        case 'group_by':           return '分组: ' + (Array.isArray(config.group_columns) ? config.group_columns.join(',') : '');
        case 'regression':         return '回归: ' + (config.target_column || '');
        case 'kmeans_cluster':    return '聚类: K=' + config.n_clusters + (config.custom_labels ? ' (' + config.custom_labels + ')' : '');
        case 'map_values':       return '映射: ' + config.column + ' (' + (Array.isArray(config.kv_pairs) ? config.kv_pairs.length + '对' : '') + ')';
        default:                   return '';
    }
}

// ---- 各类型配置面板渲染函数 ----

function renderFileSourceConfig(node) {
    const config = node.config;
    const allFiles = DAG.uploadedFiles;
    let html = '';

    if (allFiles.length > 0) {
        html += '<div class="mb-2"><strong>已上传文件 (' + allFiles.length + '个):</strong></div>';
        html += '<div class="list-group list-group-flush mb-2" style="max-height:200px;overflow-y:auto;font-size:12px;">';
        allFiles.forEach(function(f, idx) {
            const isMain = f.filename === DAG.mainFile;
            const colsStr = (f.columns && f.columns.length > 0)
                ? '<div class="text-muted" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">列: ' + f.columns.slice(0, 10).join(', ') + (f.columns.length>10?'...':'') + '</div>'
                : '<div class="text-muted" style="font-size:11px;">点击预览查看列名</div>';
            const actions = isMain
                ? '<span class="badge bg-primary">主文件</span>'
                : '<button class="btn btn-xs btn-outline-primary set-main-file" data-filename="' + f.filename + '" style="font-size:11px;padding:1px 6px;">主文件</button>';
            html += '<div class="list-group-item py-1">' +
                '<div class="d-flex justify-content-between align-items-center">' +
                '<div style="flex:1;min-width:0;">' +
                '<strong>' + (f.original_name || f.filename) + '</strong>' +
                '<span class="ms-1 text-muted">' + (f.rows||'?') + '行 ' + (f.column_count || (f.columns ? f.columns.length : '?')) + '列</span>' +
                colsStr +
                '</div>' +
                '<div class="d-flex align-items-center gap-1 flex-shrink-0 ms-2">' +
                '<button class="btn btn-xs btn-outline-info preview-file-btn" data-filename="' + f.filename + '" style="font-size:11px;padding:1px 4px;">预览</button>' +
                actions +
                '</div></div></div>';
        });
        html += '</div>';

        // 预览区域
        html += '<div id="file-preview-area" class="mb-2" style="display:none;max-height:200px;overflow:auto;border:1px solid #dee2e6;border-radius:4px;padding:8px;background:#f8f9fa;"></div>';

        html += '<div class="mb-2"><input type="file" class="form-control form-control-sm" id="cfg-file-input" accept=".xlsx,.xls,.csv" multiple></div>';
        html += '<button class="btn btn-sm btn-outline-primary" id="cfg-btn-upload-more">+ 添加更多文件</button> ';
        html += '<button class="btn btn-sm btn-outline-danger" id="cfg-btn-clear-files">清空全部文件</button>';
    } else {
        html += '<div class="alert alert-warning">请上传 Excel 或 CSV 文件（支持多选）</div>';
        html += '<div class="mb-2"><input type="file" class="form-control form-control-sm" id="cfg-file-input" accept=".xlsx,.xls,.csv" multiple></div>';
        html += '<div id="cfg-existing-files"></div>';
        html += '<button class="btn btn-primary btn-sm" id="cfg-btn-upload">上传</button>';
    }
    $('#config-body').html(html);

    if (allFiles.length > 0) {
        // 设为主文件
        $('#config-body').on('click', '.set-main-file', function() {
            DAG.mainFile = $(this).data('filename');
            showNotify('已切换主文件为: ' + DAG.mainFile);
            renderFileSourceConfig(node);
        });
        // 预览文件
        $('#config-body').on('click', '.preview-file-btn', function() {
            const fname = $(this).data('filename');
            previewFileData(fname);
        });
        // 添加更多
        $('#cfg-btn-upload-more').on('click', function() {
            const fileInput = document.getElementById('cfg-file-input');
            if (fileInput && fileInput.files.length > 0) {
                doUploadFiles(node.id, fileInput.files);
            }
        });
        // 清空
        $('#cfg-btn-clear-files').on('click', function() {
            DAG.uploadedFiles = [];
            DAG.mainFile = null;
            node.config = getDefaultConfig('file_source');
            node.configured = false;
            updateNodeBadge(node.id);
            renderFileSourceConfig(node);
        });
    } else {
        $('#cfg-btn-upload').on('click', function() {
            const fileInput = document.getElementById('cfg-file-input');
            if (fileInput && fileInput.files.length > 0) {
                doUploadFiles(node.id, fileInput.files);
            } else {
                showNotify('请选择文件', 'warning');
            }
        });
        loadExistingFilesForConfig(node.id);
    }
}

function previewFileData(filename) {
    var area = $('#file-preview-area');
    area.show().html('<div class="text-center py-2"><div class="spinner-border spinner-border-sm text-primary"></div> 加载中...</div>');

    $.ajax({
        url: '/preview/' + encodeURIComponent(filename),
        type: 'GET',
        success: function(response) {
            if (!response.success) {
                area.html('<div class="text-danger">加载失败: ' + (response.error || '') + '</div>');
                return;
            }
            var cols = response.columns || [];
            var data = response.preview_data || [];
            var html = '<div class="fw-bold mb-1">' + filename + '</div>';
            html += '<div class="text-muted small mb-1">共 ' + response.total_rows + ' 行, ' + cols.length + ' 列, 显示前 ' + data.length + ' 行</div>';
            html += '<table class="table table-sm table-bordered mb-0" style="font-size:11px;">';
            html += '<thead style="position:sticky;top:0;background:#dee2e6;"><tr>';
            cols.forEach(function(c) { html += '<th style="white-space:nowrap;">' + c + '</th>'; });
            html += '</tr></thead><tbody>';
            data.forEach(function(row) {
                html += '<tr>';
                cols.forEach(function(c) {
                    html += '<td style="white-space:nowrap;">' + (row[c] !== null && row[c] !== undefined ? String(row[c]) : '') + '</td>';
                });
                html += '</tr>';
            });
            html += '</tbody></table>';
            area.html(html);
        },
        error: function(xhr) {
            area.html('<div class="text-danger">预览失败: ' + extractAjaxError(xhr) + '</div>');
        }
    });
}

function renderOutputConfig(node) {
    const html = '<div class="alert alert-info">结果输出节点是流水线的终点。</div>' +
        '<div class="form-check">' +
        '<input class="form-check-input" type="checkbox" id="cfg-auto-download" checked>' +
        '<label class="form-check-label">处理完成后自动下载结果</label></div>';
    $('#config-body').html(html);
    node.configured = true;
    updateNodeBadge(node.id);
}

function renderRenameConfig(node) {
    const cols = getAvailableColumns(node.id);
    const html = `
        <div class="mb-2">
            <label class="form-label">列名：</label>
            <select class="form-select" id="cfg-column">
                <option value="">-- 请选择 --</option>
                ${cols.map(c => `<option value="${c}" ${node.config.column === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">新列名：</label>
            <input type="text" class="form-control" id="cfg-new-name" value="${node.config.new_name}" placeholder="输入新名称">
        </div>`;
    $('#config-body').html(html);
}

function renderDeleteConfig(node) {
    const cols = getAvailableColumns(node.id);
    const selected = node.config.columns || [];
    const html = `
        <div class="mb-2">
            <label class="form-label">选择要删除的列（可多选）：</label>
            <select class="form-select" id="cfg-columns" multiple size="8">
                ${cols.map(c => `<option value="${c}" ${selected.indexOf(c) !== -1 ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
            <small class="text-muted">按住 Ctrl/Cmd 多选</small>
        </div>`;
    $('#config-body').html(html);
}

function renderFilterConfig(node) {
    const cols = getAvailableColumns(node.id);
    const conditions = [
        { v: '>', l: '大于' },
        { v: '>=', l: '大于等于' },
        { v: '<', l: '小于' },
        { v: '<=', l: '小于等于' },
        { v: '==', l: '等于' },
        { v: '!=', l: '不等于' },
        { v: 'contains', l: '包含' },
    ];
    const html = `
        <div class="mb-2">
            <label class="form-label">列名：</label>
            <select class="form-select" id="cfg-column">
                <option value="">-- 请选择 --</option>
                ${cols.map(c => `<option value="${c}" ${node.config.column === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">条件：</label>
            <select class="form-select" id="cfg-condition">
                ${conditions.map(cond =>
                    `<option value="${cond.v}" ${node.config.condition === cond.v ? 'selected' : ''}>${cond.l} (${cond.v})</option>`
                ).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">值：</label>
            <input type="text" class="form-control" id="cfg-value" value="${node.config.value}" placeholder="输入比较值">
        </div>`;
    $('#config-body').html(html);
}

function renderCalculateConfig(node) {
    const cols = getAvailableColumns(node.id);
    const html = `
        <div class="mb-2">
            <label class="form-label">新列名称：</label>
            <input type="text" class="form-control" id="cfg-new-column" value="${node.config.new_column}" placeholder="输入新列名">
        </div>
        <div class="mb-2">
            <label class="form-label">计算方式：</label>
            <select class="form-select" id="cfg-calc-type">
                <option value="formula" ${node.config.calc_type === 'formula' ? 'selected' : ''}>使用公式</option>
                <option value="function" ${node.config.calc_type === 'function' ? 'selected' : ''}>使用函数</option>
            </select>
        </div>
        <div class="mb-2" id="cfg-formula-group" ${node.config.calc_type === 'function' ? 'style="display:none"' : ''}>
            <label class="form-label">计算公式：</label>
            <input type="text" class="form-control" id="cfg-formula" value="${node.config.formula}" placeholder="例如: 数量 * 单价">
            <small class="text-muted">中文列名需用反引号，如 \`销售数量\` * \`销售单价\`</small>
        </div>
        <div class="mb-2" id="cfg-function-group" ${node.config.calc_type !== 'function' ? 'style="display:none"' : ''}>
            <label class="form-label">选择函数：</label>
            <select class="form-select" id="cfg-function">
                <option value="sum" ${node.config.function === 'sum' ? 'selected' : ''}>求和 sum</option>
                <option value="mean" ${node.config.function === 'mean' ? 'selected' : ''}>平均值 mean</option>
                <option value="max" ${node.config.function === 'max' ? 'selected' : ''}>最大值 max</option>
                <option value="min" ${node.config.function === 'min' ? 'selected' : ''}>最小值 min</option>
                <option value="count" ${node.config.function === 'count' ? 'selected' : ''}>计数 count</option>
                <option value="upper" ${node.config.function === 'upper' ? 'selected' : ''}>大写 upper</option>
                <option value="lower" ${node.config.function === 'lower' ? 'selected' : ''}>小写 lower</option>
                <option value="len" ${node.config.function === 'len' ? 'selected' : ''}>长度 len</option>
                <option value="strip" ${node.config.function === 'strip' ? 'selected' : ''}>去空格 strip</option>
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">可用列（点击插入公式）：</label>
            <div class="d-flex flex-wrap gap-1">${cols.map(c => `<button type="button" class="btn btn-sm btn-outline-primary column-btn" data-col="${c}">${c}</button>`).join('')}</div>
        </div>`;
    $('#config-body').html(html);

    // 绑定切换
    $('#cfg-calc-type').off('change').on('change', function() {
        if ($(this).val() === 'formula') { $('#cfg-formula-group').show(); $('#cfg-function-group').hide(); }
        else { $('#cfg-formula-group').hide(); $('#cfg-function-group').show(); }
    });

    // 列按钮点击插入公式
    $('#config-body').off('click', '.column-btn').on('click', '.column-btn', function(e) {
        e.preventDefault();
        e.stopPropagation();
        const col = $(this).data('col');
        const input = document.getElementById('cfg-formula');
        if (input) {
            // 使用原生 DOM API 避免触发 jQuery change 事件，
            // 防止 change → collectConfigFromForm → updateNodeBadge
            // → jsPlumb repaint 导致按钮消失
            input.value += '`' + col + '`';
            input.focus();
            // 手动保存配置，确保公式立即同步到 node.config
            collectConfigFromForm(node.id);
        }
    });
}

function renderModifyConfig(node) {
    const cols = getAvailableColumns(node.id);
    const html = `
        <div class="mb-2">
            <label class="form-label">选择要修改的列：</label>
            <select class="form-select" id="cfg-column">
                <option value="">-- 请选择 --</option>
                ${cols.map(c => `<option value="${c}" ${node.config.column === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">修改方式：</label>
            <select class="form-select" id="cfg-modify-type">
                <option value="replace" ${node.config.modify_type === 'replace' ? 'selected' : ''}>批量替换</option>
                <option value="function" ${node.config.modify_type === 'function' ? 'selected' : ''}>应用函数</option>
                <option value="condition" ${node.config.modify_type === 'condition' ? 'selected' : ''}>条件修改</option>
            </select>
        </div>
        <div id="cfg-modify-replace" class="modify-sub" ${node.config.modify_type !== 'replace' ? 'style="display:none"' : ''}>
            <div class="mb-2">
                <label class="form-label">查找内容：</label>
                <input type="text" class="form-control" id="cfg-find" value="${node.config.find}">
            </div>
            <div class="mb-2">
                <label class="form-label">替换为：</label>
                <input type="text" class="form-control" id="cfg-replace" value="${node.config.replace}">
            </div>
        </div>
        <div id="cfg-modify-function" class="modify-sub" ${node.config.modify_type !== 'function' ? 'style="display:none"' : ''}>
            <div class="mb-2">
                <label class="form-label">选择函数：</label>
                <select class="form-select" id="cfg-function">
                    <option value="upper" ${node.config.function === 'upper' ? 'selected' : ''}>转大写</option>
                    <option value="lower" ${node.config.function === 'lower' ? 'selected' : ''}>转小写</option>
                    <option value="strip" ${node.config.function === 'strip' ? 'selected' : ''}>去空格</option>
                    <option value="title" ${node.config.function === 'title' ? 'selected' : ''}>首字母大写</option>
                    <option value="len" ${node.config.function === 'len' ? 'selected' : ''}>长度</option>
                    <option value="round" ${node.config.function === 'round' ? 'selected' : ''}>四舍五入</option>
                    <option value="abs" ${node.config.function === 'abs' ? 'selected' : ''}>绝对值</option>
                    <option value="int" ${node.config.function === 'int' ? 'selected' : ''}>转整数</option>
                    <option value="float" ${node.config.function === 'float' ? 'selected' : ''}>转浮点</option>
                </select>
            </div>
        </div>
        <div id="cfg-modify-condition" class="modify-sub" ${node.config.modify_type !== 'condition' ? 'style="display:none"' : ''}>
            <div class="mb-2">
                <label class="form-label">条件列：</label>
                <select class="form-select" id="cfg-cond-column">
                    <option value="">-- 请选择 --</option>
                    ${cols.map(c => `<option value="${c}" ${node.config.cond_column === c ? 'selected' : ''}>${c}</option>`).join('')}
                </select>
            </div>
            <div class="mb-2">
                <label class="form-label">条件：</label>
                <input type="text" class="form-control" id="cfg-cond-expr" value="${node.config.cond_expr}" placeholder="例如: > 100">
            </div>
            <div class="mb-2">
                <label class="form-label">满足条件时设置：</label>
                <input type="text" class="form-control" id="cfg-cond-value" value="${node.config.cond_value}" placeholder="新值">
            </div>
        </div>`;
    $('#config-body').html(html);

    $('#cfg-modify-type').on('change', function() {
        $('.modify-sub').hide();
        var v = $(this).val();
        if (v === 'replace') $('#cfg-modify-replace').show();
        else if (v === 'function') $('#cfg-modify-function').show();
        else if (v === 'condition') $('#cfg-modify-condition').show();
    });
}

function renderMergeConfig(node) {
    const fileOpts = DAG.uploadedFiles.filter(function(f) { return f.filename !== DAG.mainFile; });
    const leftCols = getAvailableColumns(node.id);

    // 获取右表（第二个文件）的列
    var rightCols = [];
    var selectedSecond = node.config.second_file;
    if (selectedSecond) {
        var f2 = DAG.uploadedFiles.find(function(f) { return f.filename === selectedSecond; });
        if (f2 && f2.columns) {
            rightCols = f2.columns;
        }
    }

    // 找出左右表共有的列（标记为推荐）
    var commonCols = leftCols.filter(function(c) { return rightCols.indexOf(c) !== -1; });

    // 构建合并列 select 的 option
    var mergeColOptions = '<option value="">-- 请选择 --</option>';
    if (leftCols.length > 0 || rightCols.length > 0) {
        // 共有列（推荐）
        if (commonCols.length > 0) {
            mergeColOptions += '<optgroup label="══ 共有列（推荐） ══">';
            commonCols.forEach(function(c) {
                var sel = node.config.merge_column === c ? ' selected' : '';
                mergeColOptions += '<option value="' + c + '"' + sel + '>' + c + '</option>';
            });
            mergeColOptions += '</optgroup>';
        }
        // 左表列
        var leftOnly = leftCols.filter(function(c) { return commonCols.indexOf(c) === -1; });
        if (leftOnly.length > 0) {
            mergeColOptions += '<optgroup label="左表（主文件）">';
            leftOnly.forEach(function(c) {
                var sel = node.config.merge_column === c ? ' selected' : '';
                mergeColOptions += '<option value="' + c + '"' + sel + '>' + c + '</option>';
            });
            mergeColOptions += '</optgroup>';
        }
        // 右表列
        var rightOnly = rightCols.filter(function(c) { return commonCols.indexOf(c) === -1; });
        if (rightOnly.length > 0) {
            mergeColOptions += '<optgroup label="右表（第二个文件）">';
            rightOnly.forEach(function(c) {
                var sel = node.config.merge_column === c ? ' selected' : '';
                mergeColOptions += '<option value="' + c + '"' + sel + '>' + c + '</option>';
            });
            mergeColOptions += '</optgroup>';
        }
    }

    const html = `
        <div class="mb-2">
            <label class="form-label">选择第二个文件：</label>
            <select class="form-select" id="cfg-second-file">
                <option value="">-- 请选择 --</option>
                ${fileOpts.map(f => `<option value="${f.filename}" ${node.config.second_file === f.filename ? 'selected' : ''}>${f.original_name || f.filename}</option>`).join('')}
            </select>
            ${fileOpts.length === 0 ? '<small class="text-muted">需要先上传至少 2 个文件</small>' : ''}
        </div>
        <div class="mb-2">
            <label class="form-label">合并类型：</label>
            <select class="form-select" id="cfg-merge-type">
                <option value="inner" ${node.config.merge_type === 'inner' ? 'selected' : ''}>内连接 inner</option>
                <option value="left" ${node.config.merge_type === 'left' ? 'selected' : ''}>左连接 left</option>
                <option value="right" ${node.config.merge_type === 'right' ? 'selected' : ''}>右连接 right</option>
                <option value="outer" ${node.config.merge_type === 'outer' ? 'selected' : ''}>外连接 outer</option>
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">合并列：</label>
            <select class="form-select" id="cfg-merge-column">
                ${mergeColOptions}
            </select>
            ${commonCols.length > 0 ? '<small class="text-success">✓ 检测到 ' + commonCols.length + ' 个共有列</small>' : (rightCols.length > 0 ? '<small class="text-warning">⚠ 未检测到共有列，请确认列名一致</small>' : '')}
        </div>`;
    $('#config-body').html(html);

    // 切换第二个文件时刷新合并列选项
    $('#cfg-second-file').off('change.merge').on('change.merge', function() {
        node.config.second_file = $(this).val();
        renderMergeConfig(node);
    });
}

function renderGroupByConfig(node) {
    const cols = getAvailableColumns(node.id);
    var groupSelected = node.config.group_columns || [];
    var aggConfig = node.config.agg_config || [];
    const html = `
        <div class="mb-2">
            <label class="form-label">分组列（多选）：</label>
            <select class="form-select" id="cfg-group-columns" multiple size="5">
                ${cols.map(c => `<option value="${c}" ${groupSelected.indexOf(c) !== -1 ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">聚合配置：</label>
            <div id="cfg-agg-list"></div>
            <button type="button" class="btn btn-sm btn-outline-success mt-1" id="cfg-btn-add-agg">+ 添加聚合</button>
            <div id="cfg-agg-data" style="display:none;">${JSON.stringify(aggConfig)}</div>
        </div>`;
    $('#config-body').html(html);

    renderAggList(node);
    $('#cfg-btn-add-agg').off('click').on('click', function() {
        node.config.agg_config.push({ column: '', function: 'sum', new_name: '' });
        renderAggList(node);
    });
}

function renderAggList(node) {
    const list = $('#cfg-agg-list');
    const cols = getAvailableColumns(node.id);
    list.empty();
    node.config.agg_config.forEach(function(agg, idx) {
        const row = $(`<div class="input-group input-group-sm mb-1 agg-row">
            <select class="form-select agg-col" style="width:35%">
                <option value="">--列--</option>
                ${cols.map(c => `<option value="${c}" ${agg.column === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
            <select class="form-select agg-func" style="width:30%">
                <option value="sum" ${agg.function === 'sum' ? 'selected' : ''}>sum</option>
                <option value="mean" ${agg.function === 'mean' ? 'selected' : ''}>mean</option>
                <option value="max" ${agg.function === 'max' ? 'selected' : ''}>max</option>
                <option value="min" ${agg.function === 'min' ? 'selected' : ''}>min</option>
                <option value="count" ${agg.function === 'count' ? 'selected' : ''}>count</option>
            </select>
            <input type="text" class="form-control agg-name" placeholder="新列名" value="${agg.new_name || ''}" style="width:25%">
            <button class="btn btn-outline-danger agg-del">×</button>
        </div>`);

        row.find('.agg-col, .agg-func, .agg-name').on('change input', function() {
            const items = list.find('.agg-row');
            node.config.agg_config = [];
            items.each(function() {
                const r = $(this);
                node.config.agg_config.push({
                    column: r.find('.agg-col').val() || '',
                    function: r.find('.agg-func').val() || 'sum',
                    new_name: r.find('.agg-name').val() || '',
                });
            });
            collectConfigFromForm(node.id);
        });

        row.find('.agg-del').on('click', function() {
            node.config.agg_config.splice(idx, 1);
            renderAggList(node);
            collectConfigFromForm(node.id);
        });

        list.append(row);
    });
}

function collectAggConfig(node) {
    // 聚合配置已经在 renderAggList 中通过事件实时更新到 node.config.agg_config
    // 这里不需要额外操作
}

function renderRegressionConfig(node) {
    const cols = getAvailableColumns(node.id);
    const html = `
        <div class="mb-2">
            <label class="form-label">自变量（特征，多选）：</label>
            <select class="form-select" id="cfg-feature-columns" multiple size="5">
                ${cols.map(c => `<option value="${c}" ${(node.config.feature_columns||[]).indexOf(c) !== -1 ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">因变量（目标 Y）：</label>
            <select class="form-select" id="cfg-target-column">
                <option value="">-- 请选择 --</option>
                ${cols.map(c => `<option value="${c}" ${node.config.target_column === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">预测列名（可选）：</label>
            <input type="text" class="form-control" id="cfg-pred-column" value="${node.config.pred_column}" placeholder="留空自动生成">
        </div>
        <div class="form-check">
            <input type="checkbox" class="form-check-input" id="cfg-show-info" ${node.config.show_info !== false ? 'checked' : ''}>
            <label class="form-check-label">输出模型信息</label>
        </div>`;
    $('#config-body').html(html);
}

function renderKmeansConfig(node) {
    const cols = getAvailableColumns(node.id);
    const html = `
        <div class="mb-2">
            <label class="form-label">聚类特征列（多选）：</label>
            <select class="form-select" id="cfg-feature-columns" multiple size="5">
                ${cols.map(c => `<option value="${c}" ${(node.config.feature_columns||[]).indexOf(c) !== -1 ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">聚类数 K：</label>
            <input type="number" class="form-control" id="cfg-n-clusters" value="${node.config.n_clusters || 3}" min="2" max="20">
        </div>
        <div class="mb-2">
            <label class="form-label">标签列名：</label>
            <input type="text" class="form-control" id="cfg-label-column" value="${node.config.label_column || '聚类标签'}">
        </div>
        <div class="mb-2">
            <label class="form-label">自定义标签名（逗号分隔，可选）：</label>
            <input type="text" class="form-control" id="cfg-custom-labels" value="${node.config.custom_labels || ''}" placeholder="例如: 高,中,低 或 优,良,差">
            <small class="text-muted">留空则使用默认标签名「簇0」「簇1」...</small>
        </div>`;
    $('#config-body').html(html);
}

function renderMapValuesConfig(node) {
    const cols = getAvailableColumns(node.id);
    const kvPairs = node.config.kv_pairs || [];
    let html = `
        <div class="mb-2">
            <label class="form-label">选择要映射的列：</label>
            <select class="form-select" id="cfg-column">
                <option value="">-- 请选择 --</option>
                ${cols.map(c => `<option value="${c}" ${node.config.column === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
        </div>
        <div class="mb-2">
            <label class="form-label">键值对映射：</label>
            <small class="text-muted d-block mb-1">原始值 → 映射后的值（未匹配的保持原值）</small>
            <div id="cfg-kv-list"></div>
            <button type="button" class="btn btn-sm btn-outline-success mt-1" id="cfg-btn-add-kv">+ 添加映射</button>
        </div>`;
    $('#config-body').html(html);
    renderKVList(node);
    $('#cfg-btn-add-kv').on('click', function() {
        node.config.kv_pairs = collectKVPairs();
        node.config.kv_pairs.push({ key: '', value: '' });
        renderKVList(node);
    });
}

function renderKVList(node) {
    const list = $('#cfg-kv-list');
    list.empty();
    const pairs = node.config.kv_pairs || [];
    pairs.forEach(function(pair, idx) {
        const row = $(`<div class="input-group input-group-sm mb-1 kv-row">
            <span class="input-group-text" style="font-size:11px;">${idx+1}.</span>
            <input type="text" class="form-control kv-key" placeholder="原始值" value="${pair.key || ''}" style="width:40%">
            <span class="input-group-text">→</span>
            <input type="text" class="form-control kv-value" placeholder="映射为" value="${pair.value || ''}" style="width:40%">
            <button class="btn btn-outline-danger kv-del">×</button>
        </div>`);
        row.find('.kv-key, .kv-value').on('change input', function() {
            collectConfigFromForm(node.id);
        });
        row.find('.kv-del').on('click', function() {
            node.config.kv_pairs.splice(idx, 1);
            renderKVList(node);
            collectConfigFromForm(node.id);
        });
        list.append(row);
    });
}

function collectKVPairs() {
    var result = [];
    $('#cfg-kv-list .kv-row').each(function() {
        var key = $(this).find('.kv-key').val() || '';
        var value = $(this).find('.kv-value').val() || '';
        if (key) result.push({ key: key, value: value });
    });
    return result;
}

// ===================================================================
// 辅助：获取可用列（从文件源推导，并累积前序节点的列变化）
// forNodeId: 可选，指定当前节点 id，只累积该节点之前（上游）的列变化
// ===================================================================
function getAvailableColumns(forNodeId) {
    // 获取文件源的基础列
    var fsrc = getFileSource();
    var baseCols = [];
    if (fsrc && fsrc.config.columns && fsrc.config.columns.length > 0) {
        baseCols = fsrc.config.columns.slice();
    } else if (DAG.uploadedFiles.length > 0 && DAG.uploadedFiles[0].columns) {
        baseCols = DAG.uploadedFiles[0].columns.slice();
    } else {
        return [];
    }

    // 无文件源或无节点 id，直接返回基础列
    if (!forNodeId || !fsrc) return baseCols;

    // 遍历 DAG 链条，累积到目标节点之前的列变化
    var cols = baseCols.slice();
    var currentId = fsrc.id;

    while (currentId) {
        var edge = DAG.edges.find(function(e) { return e.sourceId === currentId; });
        if (!edge) break;

        var nextNode = DAG.nodes.get(edge.targetId);
        if (!nextNode) break;

        // 到达目标节点时停止（不包含目标节点自身的变更）
        if (nextNode.id === forNodeId) break;
        if (nextNode.type === 'output') break;

        // 将该节点的列变更应用到 cols
        applyColumnMutation(cols, nextNode);

        currentId = nextNode.id;
    }

    return cols;
}

// 将单个操作节点的列变化应用到 cols 数组（原地修改）
function applyColumnMutation(cols, node) {
    var config = node.config;
    switch (node.type) {
        case 'calculate_column':
            if (config.new_column && cols.indexOf(config.new_column) === -1) {
                cols.push(config.new_column);
            }
            break;
        case 'rename_column':
            var idx = cols.indexOf(config.column);
            if (idx !== -1) {
                cols[idx] = config.new_name;
            } else if (config.new_name && cols.indexOf(config.new_name) === -1) {
                cols.push(config.new_name);
            }
            break;
        case 'delete_column':
            if (config.columns) {
                for (var i = cols.length - 1; i >= 0; i--) {
                    if (config.columns.indexOf(cols[i]) !== -1) {
                        cols.splice(i, 1);
                    }
                }
            }
            break;
        case 'group_by':
            // 分组聚合后列结构完全改变
            var newCols = [];
            if (config.group_columns) {
                config.group_columns.forEach(function(c) {
                    if (newCols.indexOf(c) === -1) newCols.push(c);
                });
            }
            if (config.agg_config) {
                config.agg_config.forEach(function(ac) {
                    var newName = ac.new_name || (ac.column + '_' + ac.function);
                    if (newCols.indexOf(newName) === -1) newCols.push(newName);
                });
            }
            cols.splice(0, cols.length);
            newCols.forEach(function(c) { cols.push(c); });
            break;
        case 'merge_files':
            var f2 = DAG.uploadedFiles.find(function(f) { return f.filename === config.second_file; });
            if (f2 && f2.columns) {
                f2.columns.forEach(function(c) {
                    if (cols.indexOf(c) === -1) cols.push(c);
                });
            }
            break;
        case 'regression':
            var predCol = config.pred_column || (config.target_column + '_预测');
            if (predCol && cols.indexOf(predCol) === -1) cols.push(predCol);
            break;
        case 'kmeans_cluster':
            var labelCol = config.label_column || '聚类标签';
            if (labelCol && cols.indexOf(labelCol) === -1) cols.push(labelCol);
            break;
        // modify_column, filter_rows, map_values 不改变列名/列数
    }
}

// ===================================================================
// 文件上传
// ===================================================================
function showUploadModal(nodeId) {
    $('#upload-modal').data('node-id', nodeId);
    $('#dag-file-input').val('');
    $('#btn-dag-upload-confirm').prop('disabled', true);
    loadExistingFilesForUpload();
    var modal = new bootstrap.Modal(document.getElementById('upload-modal'));
    modal.show();
}

function loadExistingFilesForUpload() {
    $.ajax({
        url: '/recent_files',
        type: 'GET',
        success: function(response) {
            if (response.files && response.files.length > 0) {
                var list = $('#dag-existing-list');
                list.empty();
                response.files.forEach(function(f) {
                    var item = $('<a href="#" class="list-group-item list-group-item-action small">' +
                        f.filename + ' (' + f.rows + '行, ' + f.column_count + '列)</a>');
                    item.on('click', function(e) {
                        e.preventDefault();
                        useExistingFile(f.filename);
                    });
                    list.append(item);
                });
                $('#dag-existing-files').show();
            }
        }
    });
}

function useExistingFile(filename) {
    var nodeId = $('#upload-modal').data('node-id');
    $.ajax({
        url: '/use_existing_file',
        type: 'POST',
        contentType: 'application/json',
        data: JSON.stringify({ filename: filename, session_id: DAG.sessionId }),
        success: function(response) {
            if (response.success) {
                DAG.sessionId = response.session_id;
                DAG.uploadedFiles = response.files;
                if (!DAG.mainFile) {
                    DAG.mainFile = filename;
                }
                var node = DAG.nodes.get(nodeId);
                if (node) {
                    node.configured = true;
                    updateNodeBadge(nodeId);
                    if (DAG.selectedNodeId === nodeId) {
                        showNodeConfig(nodeId);
                    }
                }
                showNotify('已加入文件: ' + filename, 'success');
                bootstrap.Modal.getInstance(document.getElementById('upload-modal')).hide();
            } else {
                showNotify('添加文件失败: ' + (response.error || ''), 'danger');
            }
        },
        error: function(xhr) {
            showNotify('添加文件失败: ' + extractAjaxError(xhr), 'danger');
        }
    });
}

function doUploadFile(nodeId, file) {
    doUploadFiles(nodeId, [file]);
}

function doUploadFiles(nodeId, fileList) {
    if (!fileList || fileList.length === 0) return;
    var formData = new FormData();
    for (var i = 0; i < fileList.length; i++) {
        formData.append('files', fileList[i]);
    }
    formData.append('session_id', DAG.sessionId);

    $.ajax({
        url: '/upload',
        type: 'POST',
        data: formData,
        processData: false,
        contentType: false,
        success: function(response) {
            if (response.success) {
                DAG.sessionId = response.session_id;
                DAG.uploadedFiles = response.files;
                if (!DAG.mainFile && response.files.length > 0) {
                    DAG.mainFile = response.files[0].filename;
                }
                var node = DAG.nodes.get(nodeId);
                if (node) {
                    node.configured = true;
                    updateNodeBadge(nodeId);
                    if (DAG.selectedNodeId === nodeId) {
                        showNodeConfig(nodeId);
                    }
                }
                showNotify('上传完成，共 ' + response.files.length + ' 个文件可用', 'success');
                try { bootstrap.Modal.getInstance(document.getElementById('upload-modal')).hide(); } catch(e) {}
            } else {
                showNotify('上传失败: ' + (response.error || ''), 'danger');
            }
        },
        error: function(xhr) {
            showNotify('上传失败: ' + extractAjaxError(xhr), 'danger');
        }
    });
}

function getFileInfo(filename, nodeId) {
    $.ajax({
        url: '/preview/' + encodeURIComponent(filename),
        type: 'GET',
        success: function(response) {
            if (response.success) {
                var node = DAG.nodes.get(nodeId);
                if (node) {
                    node.config.filename = filename;
                    node.config.columns = response.columns;
                    node.config.rows = response.total_rows;
                    node.configured = true;
                    updateNodeBadge(nodeId);
                    // 刷新配置面板
                    if (DAG.selectedNodeId === nodeId) {
                        showNodeConfig(nodeId);
                    }
                    showNotify('文件已加载: ' + filename + ' (' + response.total_rows + '行, ' + response.columns.length + '列)', 'success');
                }
            }
        },
        error: function(xhr) {
            showNotify('读取文件信息失败: ' + extractAjaxError(xhr), 'danger');
        }
    });
}

function loadExistingFilesForConfig(nodeId) {
    $.ajax({
        url: '/recent_files',
        type: 'GET',
        success: function(response) {
            if (response.files && response.files.length > 0) {
                var container = $('#cfg-existing-files');
                var html = '<label class="form-label mt-2">或选择已有文件：</label><div class="list-group list-group-flush">';
                response.files.forEach(function(f) {
                    html += '<a href="#" class="list-group-item list-group-item-action small existing-file-item" data-filename="' + f.filename + '">' +
                        f.filename + ' (' + f.rows + '行)</a>';
                });
                html += '</div>';
                container.html(html);
                container.find('.existing-file-item').on('click', function(e) {
                    e.preventDefault();
                    useExistingFile($(this).data('filename'));
                });
            }
        }
    });
}

function loadRecentFiles() {
    // 页面加载时预加载最近文件列表
    $.ajax({
        url: '/recent_files',
        type: 'GET',
        success: function(response) {
            if (response.files && response.files.length > 0) {
                DAG.uploadedFiles = response.files;
            }
        }
    });
}

// ===================================================================
// 流水线执行
// ===================================================================
function executePipeline() {
    // 1. 验证所有节点已配置
    var fileSource = getFileSource();
    if (!fileSource || !fileSource.configured) {
        showNotify('请先上传文件到文件源节点', 'warning');
        return;
    }

    var outputNode = getOutputNode();
    if (!outputNode) {
        showNotify('请添加一个结果输出节点', 'warning');
        return;
    }

    // 2. 获取线性操作序列
    var orderedOps = getOrderedOperations();
    if (orderedOps.length === 0) {
        showNotify('没有可执行的操作，请连接操作节点', 'warning');
        return;
    }

    // 检查所有操作节点是否已配置
    var allConfigured = orderedOps.every(function(op) {
        var node = DAG.nodes.get(op.nodeId);
        return node && node.configured;
    });
    if (!allConfigured) {
        showNotify('存在未配置的操作节点，请检查', 'warning');
        return;
    }

    // 3. 转换为后端 API 格式
    var operations = orderedOps.map(function(op) {
        return op.config;
    });

    // 4. 调用后端 /process
    updateStatus('正在执行流水线...');
    $('#btn-dag-execute').prop('disabled', true).text('执行中...');

    $.ajax({
        url: '/process',
        type: 'POST',
        contentType: 'application/json',
        data: JSON.stringify({
            operations: operations,
            main_file: DAG.mainFile,
            session_id: DAG.sessionId
        }),
        success: function(response) {
            if (response.success) {
                DAG.resultData = response;
                DAG.codeData = response.code;
                showNotify('处理完成！' + response.result_rows + '行 × ' + response.result_cols + '列', 'success');
                showResultModal(response);
                updateStatus('执行完成');
            } else {
                showNotify('处理失败: ' + (response.error || '未知错误'), 'danger');
                updateStatus('执行失败');
            }
        },
        error: function(xhr) {
            showNotify('处理失败: ' + extractAjaxError(xhr), 'danger');
            updateStatus('执行失败');
        },
        complete: function() {
            $('#btn-dag-execute').prop('disabled', false).text('▶ 执行流水线');
        }
    });
}

function getOrderedOperations() {
    var fileSource = getFileSource();
    if (!fileSource) return [];

    var result = [];
    var currentId = fileSource.id;

    // 遍历 DAG 边
    while (true) {
        var edge = DAG.edges.find(function(e) { return e.sourceId === currentId; });
        if (!edge) break;

        var nextNode = DAG.nodes.get(edge.targetId);
        if (!nextNode) break;

        if (nextNode.type === 'output') break;

        result.push({
            nodeId: nextNode.id,
            config: convertToOperationConfig(nextNode)
        });

        currentId = nextNode.id;
    }

    return result;
}

function convertToOperationConfig(node) {
    var op = {
        type: node.type,
        description: getNodeSummary(node) || OPERATION_META[node.type]?.name || node.type,
    };

    // 复制配置字段
    switch (node.type) {
        case 'rename_column':
            op.column = node.config.column;
            op.new_name = node.config.new_name;
            break;
        case 'delete_column':
            op.columns = node.config.columns;
            break;
        case 'filter_rows':
            op.column = node.config.column;
            op.condition = node.config.condition;
            op.value = node.config.value;
            break;
        case 'calculate_column':
            op.new_column = node.config.new_column;
            op.calc_type = node.config.calc_type;
            op.formula = node.config.formula;
            op.function = node.config.function;
            op.target_column = node.config.target_column;
            break;
        case 'modify_column':
            op.column = node.config.column;
            op.modify_type = node.config.modify_type;
            op.find = node.config.find;
            op.replace = node.config.replace;
            op.function = node.config.function;
            op.cond_column = node.config.cond_column;
            op.cond_expr = node.config.cond_expr;
            op.cond_value = node.config.cond_value;
            break;
        case 'merge_files':
            op.second_file = node.config.second_file;
            op.merge_type = node.config.merge_type;
            op.merge_column = node.config.merge_column;
            break;
        case 'group_by':
            op.group_columns = node.config.group_columns;
            op.agg_config = node.config.agg_config;
            break;
        case 'regression':
            op.feature_columns = node.config.feature_columns;
            op.target_column = node.config.target_column;
            op.pred_column = node.config.pred_column;
            op.show_info = node.config.show_info;
            break;
        case 'kmeans_cluster':
            op.feature_columns = node.config.feature_columns;
            op.n_clusters = node.config.n_clusters;
            op.label_column = node.config.label_column;
            op.custom_labels = node.config.custom_labels;
            break;
        case 'map_values':
            op.column = node.config.column;
            op.kv_pairs = node.config.kv_pairs;
            break;
    }

    return op;
}

// ===================================================================
// 结果弹窗
// ===================================================================
function showResultModal(data) {
    $('#dag-result-filename').text(data.result_filename);
    $('#dag-result-rows').text(data.result_rows);
    $('#dag-result-cols').text(data.result_cols);

    // 预览
    var previewDiv = $('#dag-result-preview');
    previewDiv.empty();
    if (data.preview_data && data.preview_data.length > 0) {
        var html = '<table class="table table-sm table-bordered table-hover"><thead class="sticky-top" style="top:0"><tr>';
        (data.preview_columns || []).forEach(function(col) {
            html += '<th>' + col + '</th>';
        });
        html += '</tr></thead><tbody>';
        data.preview_data.forEach(function(row) {
            html += '<tr>';
            (data.preview_columns || []).forEach(function(col) {
                html += '<td>' + (row[col] !== undefined && row[col] !== null ? String(row[col]) : '') + '</td>';
            });
            html += '</tr>';
        });
        html += '</tbody></table>';
        if (data.preview_data.length < data.result_rows) {
            html += '<p class="text-muted small">显示前 ' + data.preview_data.length + ' 行，共 ' + data.result_rows + ' 行</p>';
        }
        previewDiv.html(html);
    } else {
        previewDiv.html('<p class="text-muted">无数据</p>');
    }

    // 代码
    var codePreview = data.code || '';
    if (codePreview.length > 3000) {
        codePreview = codePreview.substring(0, 3000) + '\n\n... (代码较长，已截断，请下载查看完整内容)';
    }
    $('#dag-code-preview').text(codePreview);

    var modal = new bootstrap.Modal(document.getElementById('dag-result-modal'));
    modal.show();
}

// ===================================================================
// 工具按钮
// ===================================================================
function bindToolbarButtons() {
    $('#btn-auto-layout').on('click', function() {
        autoLayout();
    });

    $('#btn-clear-canvas').on('click', function() {
        if (DAG.nodes.size === 0) return;
        if (!confirm('确定清空画布？所有节点和连接将丢失。')) return;
        clearCanvas();
    });

    $('#btn-dag-execute').on('click', function() {
        executePipeline();
    });

    $('#btn-dag-gencode').on('click', function() {
        // 先执行，然后展示代码
        executePipeline();
    });

    $('#btn-reset-dag').on('click', function() {
        if (DAG.nodes.size === 0 && DAG.edges.length === 0) return;
        if (!confirm('确定重新开始？当前画布内容将丢失。')) return;
        resetAll();
    });

    // === 流水线保存/加载 ===
    $('#btn-dag-save').on('click', function() {
        if (DAG.nodes.size === 0) { showNotify('画布为空，无法保存', 'warning'); return; }
        $('#pipeline-save-name').val('');
        (new bootstrap.Modal(document.getElementById('save-pipeline-modal'))).show();
    });

    $('#btn-dag-load').on('click', function() {
        loadPipelineList();
        (new bootstrap.Modal(document.getElementById('load-pipeline-modal'))).show();
    });

    $('#btn-pipeline-save-confirm').on('click', function() {
        var name = $('#pipeline-save-name').val().trim();
        if (!name) { showNotify('请输入流水线名称', 'warning'); return; }
        savePipeline(name);
    });
}

function bindModalEvents() {
    // 上传弹窗
    $('#dag-file-input').on('change', function() {
        $('#btn-dag-upload-confirm').prop('disabled', this.files.length === 0);
        $('#upload-multi-hint').text(this.files.length > 1 ? '已选 ' + this.files.length + ' 个文件' : '');
    });

    $('#btn-dag-upload-confirm').on('click', function() {
        var nodeId = $('#upload-modal').data('node-id');
        var fileInput = document.getElementById('dag-file-input');
        if (fileInput && fileInput.files.length > 0) {
            doUploadFiles(nodeId, fileInput.files);
        }
    });

    // 结果弹窗 tab 切换
    $('[data-dag-tab]').on('click', function() {
        var tab = $(this).data('dag-tab');
        $('[data-dag-tab]').removeClass('active');
        $(this).addClass('active');
        if (tab === 'preview') {
            $('#dag-result-preview').show();
            $('#dag-result-code').hide();
        } else {
            $('#dag-result-preview').hide();
            $('#dag-result-code').show();
        }
    });

    // 下载结果
    $('#btn-dag-download-result').on('click', function() {
        var filename = $('#dag-result-filename').text();
        if (filename) {
            window.location.href = '/download_result?filename=' + encodeURIComponent(filename);
        }
    });

    // 下载代码
    $('#btn-dag-download-code').on('click', function() {
        if (DAG.codeData) {
            var blob = new Blob([DAG.codeData], { type: 'text/plain;charset=utf-8' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'generated_code_' + Date.now() + '.py';
            a.click();
            URL.revokeObjectURL(url);
        }
    });
}

function bindConfigEvents() {
    // 配置面板内的动态事件委托由 showNodeConfig 处理
}

// ===================================================================
// 自动排列
// ===================================================================
function autoLayout() {
    var fileSource = getFileSource();
    if (!fileSource) {
        showNotify('请先添加文件源节点', 'warning');
        return;
    }

    var x = 40;
    var y = 60;
    var nodeW = 180;
    var gapX = 40;
    var gapY = 80;

    // 文件源
    moveNodeTo(fileSource.id, x, y);

    // 遍历链条
    var currentId = fileSource.id;
    x += nodeW + gapX;

    while (true) {
        var edge = DAG.edges.find(function(e) { return e.sourceId === currentId; });
        if (!edge) break;
        var nextId = edge.targetId;
        moveNodeTo(nextId, x, y);
        currentId = nextId;
        x += nodeW + gapX;
    }

    DAG.instance.repaintEverything();
}

function moveNodeTo(id, x, y) {
    $('#' + id).css({ left: x + 'px', top: y + 'px' });
}

// ===================================================================
// 清空与重置
// ===================================================================
function clearCanvas() {
    var nodeIds = Array.from(DAG.nodes.keys());
    nodeIds.forEach(function(id) { deleteNode(id); });
    DAG.edges = [];
    updateStats();
    updateStatus('画布已清空');
    $('.canvas-placeholder').show();
}

function resetAll() {
    clearCanvas();
    DAG.sessionId = generateSessionId();
    DAG.uploadedFiles = [];
    DAG.mainFile = null;
    DAG.resultData = null;
    DAG.codeData = null;
    showConfigPlaceholder();
    updateStatus('已重置');
}

// ===================================================================
// 工具函数
// ===================================================================
function hasFileSource() {
    return Array.from(DAG.nodes.values()).some(function(n) { return n.type === 'file_source'; });
}

function hasOutputNode() {
    return Array.from(DAG.nodes.values()).some(function(n) { return n.type === 'output'; });
}

function getFileSource() {
    return Array.from(DAG.nodes.values()).find(function(n) { return n.type === 'file_source'; });
}

function getOutputNode() {
    return Array.from(DAG.nodes.values()).find(function(n) { return n.type === 'output'; });
}

function getNodeTitle(id) {
    var node = DAG.nodes.get(id);
    if (!node) return id;
    return OPERATION_META[node.type]?.name || node.type;
}

function getOpDisplayName(opType) {
    if (opType === 'file_source') return '📄 文件源';
    if (opType === 'output') return '📥 结果输出';
    var meta = OPERATION_META[opType];
    return meta ? meta.name : opType;
}

function generateSessionId() {
    var d = new Date();
    return d.getFullYear() +
        ('0' + (d.getMonth() + 1)).slice(-2) +
        ('0' + d.getDate()).slice(-2) +
        ('0' + d.getHours()).slice(-2) +
        ('0' + d.getMinutes()).slice(-2) +
        ('0' + d.getSeconds()).slice(-2) +
        ('00' + d.getMilliseconds()).slice(-3);
}

function updateStats() {
    $('#dag-node-count').text('节点: ' + DAG.nodes.size);
    $('#dag-edge-count').text('连接: ' + DAG.edges.length);
}

function updateStatus(msg) {
    $('#dag-status').text('状态: ' + msg);
}

function showNotify(msg, type) {
    type = type || 'info';
    var bgMap = { success: 'text-bg-success', danger: 'text-bg-danger', warning: 'text-bg-warning', info: 'text-bg-info' };
    var iconMap = { success: '✓', danger: '✕', warning: '⚠', info: 'ℹ' };
    var id = 'toast-' + Date.now() + Math.random().toString(36).slice(2, 6);
    var html = '<div id="' + id + '" class="toast ' + (bgMap[type] || 'text-bg-info') + '" role="alert" style="min-width: 300px; max-width: 450px;">' +
        '<div class="d-flex">' +
        '<div class="toast-body"><strong>' + (iconMap[type] || 'ℹ') + '</strong> ' + escapeHtml(msg) + '</div>' +
        '<button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button>' +
        '</div></div>';
    $('#toast-container').append(html);
    var el = document.getElementById(id);
    var toast = new bootstrap.Toast(el, { delay: type === 'danger' ? 8000 : 4000 });
    toast.show();
    el.addEventListener('hidden.bs.toast', function() { el.remove(); });
}

function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function extractAjaxError(xhr, defaultMsg) {
    defaultMsg = defaultMsg || '请求失败';
    if (xhr.responseJSON && xhr.responseJSON.error) return xhr.responseJSON.error;
    if (xhr.responseText) {
        try {
            var parsed = JSON.parse(xhr.responseText);
            if (parsed && parsed.error) return parsed.error;
            if (parsed && parsed.message) return parsed.message;
        } catch (e) {
            var text = xhr.responseText.trim();
            if (text.length > 0 && text.length < 300) return text;
        }
    }
    var status = xhr.status || 0;
    if (status === 0) return defaultMsg + '（无法连接服务器）';
    if (status === 500) return defaultMsg + '（服务器内部错误）';
    return defaultMsg + '（HTTP ' + status + '）';
}
