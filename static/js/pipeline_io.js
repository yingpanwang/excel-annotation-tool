/**
 * DAG 流水线保存/加载
 */
/* global DAG, showNotify, clearCanvas, createNode, OPERATION_META, bootstrap, extractAjaxError */

// 串行化 DAG 状态
function serializeDAG() {
    var nodes = [];
    DAG.nodes.forEach(function(node) {
        var el = $('#' + node.id);
        nodes.push({
            id: node.id,
            type: node.type,
            config: node.config,
            configured: node.configured,
            x: parseInt(el.css('left')) || 0,
            y: parseInt(el.css('top')) || 0,
        });
    });
    return {
        nodes: nodes,
        edges: DAG.edges.slice(),
        main_file: DAG.mainFile,
        node_counter: DAG.nodeCounter,
    };
}

// 反串行化并渲染 DAG
function deserializeDAG(data) {
    clearCanvas();
    DAG.nodeCounter = 0;  // 重置计数器，让 createNode 重新分配

    var nodes = data.nodes || [];
    var edges = data.edges || [];
    DAG.mainFile = data.main_file || null;

    // 已保存的节点 id 到新 id 的映射
    var idMap = {};

    // 第一步：用 createNode 为每个节点创建 DOM + jsPlumb 端点 + 可拖拽
    nodes.forEach(function(nd) {
        // 暂时把 nodeCounter 设为旧 ID 对应的数字，让 createNode 生成相同的 id
        // 但 createNode 用的是自增 DAG.nodeCounter，我们要保留原始 id
        // 方案：手动设置 DOM 后再调用 createNode 内部逻辑太复杂
        // 改为：直接创建节点 DOM，然后手动注册 jsPlumb

        var savedId = nd.id;
        var opType = nd.type;
        var isFileSource = opType === 'file_source';
        var isOutput = opType === 'output';

        // 如果是 file_source，不自动弹出上传窗（createNode 会自动弹）
        // 所以我们手工创建，只对非 file_source 用 createNode
        if (isFileSource || isOutput) {
            // 手工创建 DOM
            var displayName = isFileSource ? '📄 文件源' : '📥 结果输出';
            var nodeClass = 'dag-node';
            if (isFileSource) nodeClass += ' file-source';
            if (isOutput) nodeClass += ' node-output';

            var html = '<div id="' + savedId + '" class="' + nodeClass
                + '" style="left:' + (nd.x||0) + 'px;top:' + (nd.y||0) + 'px;">'
                + '<div class="node-header"><span>' + displayName + '</span>'
                + '<button class="node-delete" title="删除节点">×</button></div>'
                + '<div class="node-body">'
                + '<div class="node-desc" id="' + savedId + '-desc">'
                + (isFileSource ? '已加载文件源' : '流水线终点') + '</div>'
                + '<div class="node-status-badge ' + (nd.configured ? 'badge-configured' : 'badge-unconfigured')
                + '" id="' + savedId + '-badge">' + (nd.configured ? '已配置' : '未配置') + '</div>'
                + '</div></div>';

            $('#dag-canvas').append(html);
            var el = $('#' + savedId);

            // 注册 jsPlumb 端点
            if (!isFileSource) {
                DAG.instance.addEndpoint(savedId, {
                    anchor: 'Top', endpoint: ['Dot', { radius: 6, cssClass: 'ep-target' }],
                    isTarget: true, maxConnections: 1,
                });
            }
            if (!isOutput) {
                DAG.instance.addEndpoint(savedId, {
                    anchor: 'Bottom', endpoint: ['Dot', { radius: 6, cssClass: 'ep-source' }],
                    isSource: true, maxConnections: 1,
                    connector: ['Bezier', { curviness: 60 }],
                });
            }
            DAG.instance.draggable(savedId, { grid: [10, 10], stop: function() { DAG.instance.repaintEverything(); } });

            // 存到 DAG.nodes
            DAG.nodes.set(savedId, {
                id: savedId, type: opType, el: el,
                config: nd.config || getDefaultConfig(opType),
                configured: !!nd.configured,
            });

            // 事件绑定
            el.on('click', function(evt) {
                if ($(evt.target).closest('.node-delete').length) return;
                selectNode(savedId);
            });
            el.find('.node-delete').on('click', function() { deleteNode(savedId); });
            if (isFileSource) {
                el.on('dblclick', function() { showUploadModal(savedId); });
            }

            if (DAG.nodeCounter < parseInt(savedId.split('-')[1] || '0')) {
                DAG.nodeCounter = parseInt(savedId.split('-')[1] || '0');
            }
        } else {
            // 普通操作节点：直接用 createNode
            var newId = createNode(opType, nd.x || 40, nd.y || 40);
            if (newId) {
                idMap[savedId] = newId;
                // 恢复配置
                var node = DAG.nodes.get(newId);
                if (node) {
                    node.config = nd.config || getDefaultConfig(opType);
                    node.configured = !!nd.configured;
                    updateNodeBadge(newId);
                    if (nd.configured) {
                        $('#' + newId + '-desc').text(getNodeSummary(node));
                    }
                }
            }
        }
    });

    // 重建连线 — 使用 jsPlumb.connect 并传入端点规格
    setTimeout(function() {
        DAG.instance.repaintEverything();
        edges.forEach(function(edge) {
            var sourceId = idMap[edge.sourceId] || edge.sourceId;
            var targetId = idMap[edge.targetId] || edge.targetId;
            // 检查两个端点的元素都存在
            if ($('#' + sourceId).length && $('#' + targetId).length) {
                // 不直接用 connect，而是用已存在的端点连接
                var conn = DAG.instance.connect({
                    source: sourceId,
                    target: targetId,
                });
                if (conn) {
                    addEdgeRecord(sourceId, targetId);
                }
            }
        });
        updateStats();
        DAG.instance.repaintEverything();
    }, 200);

    $('.canvas-placeholder').hide();
    updateStats();
    updateStatus('流水线已加载');
    DAG.instance.repaintEverything();
}

// 保存流水线
function savePipeline(name) {
    var data = serializeDAG();
    $.ajax({
        url: '/api/pipelines',
        type: 'POST',
        contentType: 'application/json',
        data: JSON.stringify({
            name: name,
            nodes: data.nodes,
            edges: data.edges,
            main_file: data.main_file,
        }),
        success: function(response) {
            if (response.success) {
                showNotify('流水线已保存: ' + response.name, 'success');
                bootstrap.Modal.getInstance(document.getElementById('save-pipeline-modal')).hide();
            } else {
                showNotify('保存失败: ' + (response.error || ''), 'danger');
            }
        },
        error: function(xhr) {
            showNotify('保存失败: ' + extractAjaxError(xhr), 'danger');
        }
    });
}

// 加载流水线列表
function loadPipelineList() {
    var list = $('#pipeline-list');
    list.html('<div class="text-center py-2"><div class="spinner-border spinner-border-sm"></div></div>');
    $.ajax({
        url: '/api/pipelines',
        type: 'GET',
        success: function(response) {
            if (!response.pipelines || response.pipelines.length === 0) {
                list.html('<div class="text-muted text-center py-3">暂无已保存的流水线</div>');
                return;
            }
            var html = '';
            response.pipelines.forEach(function(p) {
                html += '<div class="list-group-item d-flex justify-content-between align-items-center">'
                    + '<div>'
                    + '<strong>' + escapeHtml(p.label) + '</strong>'
                    + '<div class="text-muted small">' + p.node_count + '节点, ' + p.edge_count + '连接 · ' + (p.saved_at || '') + '</div>'
                    + '</div>'
                    + '<div class="btn-group btn-group-sm">'
                    + '<button class="btn btn-outline-primary load-pipeline-btn" data-name="' + p.name + '">加载</button>'
                    + '<button class="btn btn-outline-danger delete-pipeline-btn" data-name="' + p.name + '">删除</button>'
                    + '</div></div>';
            });
            list.html(html);

            list.find('.load-pipeline-btn').on('click', function() {
                loadPipeline($(this).data('name'));
            });
            list.find('.delete-pipeline-btn').on('click', function() {
                var name = $(this).data('name');
                if (confirm('确定删除流水线 "' + name + '"？')) {
                    deletePipeline(name);
                }
            });
        },
        error: function(xhr) {
            list.html('<div class="text-danger text-center py-2">加载失败: ' + extractAjaxError(xhr) + '</div>');
        }
    });
}

function loadPipeline(name) {
    $.ajax({
        url: '/api/pipelines/' + encodeURIComponent(name),
        type: 'GET',
        success: function(response) {
            if (response.success) {
                deserializeDAG(response.pipeline);
                bootstrap.Modal.getInstance(document.getElementById('load-pipeline-modal')).hide();
            } else {
                showNotify('加载失败: ' + (response.error || ''), 'danger');
            }
        },
        error: function(xhr) {
            showNotify('加载失败: ' + extractAjaxError(xhr), 'danger');
        }
    });
}

function deletePipeline(name) {
    $.ajax({
        url: '/api/pipelines/' + encodeURIComponent(name),
        type: 'DELETE',
        success: function(response) {
            if (response.success) {
                showNotify('流水线已删除', 'success');
                loadPipelineList();
            } else {
                showNotify('删除失败: ' + (response.error || ''), 'danger');
            }
        },
        error: function(xhr) {
            showNotify('删除失败: ' + extractAjaxError(xhr), 'danger');
        }
    });
}
