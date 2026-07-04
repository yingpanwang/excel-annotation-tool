// Excel标注处理工具 - 前端交互

let sessionId = null;
let uploadedFiles = [];
let currentPreviewFile = null;
// 缓存已预览的文件数据 { filename: { columns, data, preview_rows, total_rows } }
let previewCache = {};
let operations = [];
let resultData = null;
let codeData = null;

// ===== 统一通知与错误处理 =====

// 显示 toast 通知（替代 alert，能显示较长文本，自动消失）
// type: success | danger | warning | info
function showNotify(msg, type) {
    type = type || 'info';
    const bgMap = { success: 'text-bg-success', danger: 'text-bg-danger', warning: 'text-bg-warning', info: 'text-bg-info' };
    const iconMap = { success: '✓', danger: '✕', warning: '⚠', info: 'ℹ' };
    const id = 'toast-' + Date.now();
    const html = '<div id="' + id + '" class="toast ' + (bgMap[type] || 'text-bg-info') + '" role="alert" style="min-width: 300px; max-width: 450px;">' +
        '<div class="d-flex">' +
        '<div class="toast-body"><strong>' + (iconMap[type] || 'ℹ') + '</strong> ' + escapeHtml(msg) + '</div>' +
        '<button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button>' +
        '</div></div>';
    $('#toast-container').append(html);
    const el = document.getElementById(id);
    const toast = new bootstrap.Toast(el, { delay: type === 'danger' ? 8000 : 4000 });
    toast.show();
    // 隐藏后自动移除 DOM
    el.addEventListener('hidden.bs.toast', function() { el.remove(); });
}

function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 从 AJAX 的 xhr 中提取后端返回的具体错误信息
// 后端统一返回 {"error": "具体原因"}，这里优先取它
function extractAjaxError(xhr, defaultMsg) {
    defaultMsg = defaultMsg || '请求失败';
    // 优先从 responseJSON.error 取（后端 jsonify 的结果）
    if (xhr.responseJSON && xhr.responseJSON.error) {
        return xhr.responseJSON.error;
    }
    // 尝试解析 responseText
    if (xhr.responseText) {
        try {
            const parsed = JSON.parse(xhr.responseText);
            if (parsed && parsed.error) return parsed.error;
            if (parsed && parsed.message) return parsed.message;
        } catch (e) {
            // responseText 不是 JSON（可能是 HTML 错误页），截取前 200 字符
            const text = xhr.responseText.trim();
            if (text.length > 0 && text.length < 300) return text;
        }
    }
    // 最后用 HTTP 状态码 + 默认信息
    const status = xhr.status || 0;
    if (status === 0) return defaultMsg + '（无法连接服务器，请检查服务是否启动）';
    if (status === 500) return defaultMsg + '（服务器内部错误）';
    return defaultMsg + '（HTTP ' + status + '）';
}

$(document).ready(function() {
    bindEvents();
    // 延迟加载操作列表，确保页面完全渲染
    setTimeout(function() {
        loadOperations();
        loadRecentFiles();
    }, 100);
});

function bindEvents() {
    // 上传文件按钮
    $('#btn-upload').off('click').on('click', uploadFiles);

    // 文件选择变化
    $('#file-input').on('change', function() {
        $('#btn-upload').prop('disabled', this.files.length === 0);
    });

    // 操作类型选择变化
    $('#operation-type').on('change', function() {
        const opType = $(this).val();
        if (opType) {
            showOperationConfig(opType);
        } else {
            $('#operation-config').hide();
        }
    });

    // 添加操作按钮
    $('#btn-add-operation').off('click').on('click', addOperation);

    // 开始处理按钮
    $('#btn-process').off('click').on('click', processFiles);

    // 下载结果按钮
    $('#btn-download-result').off('click').on('click', downloadResult);

    // 下载代码按钮
    $('#btn-download-code').off('click').on('click', downloadCode);

    // 重新开始按钮
    $('#btn-reset').off('click').on('click', resetPage);
}

function loadOperations() {
    $.ajax({
        url: '/get_operations',
        type: 'GET',
        success: function(response) {
            if (response.operations) {
                const select = $('#operation-type');
                select.empty();
                select.append('<option value="">-- 请选择操作类型 --</option>');
                response.operations.forEach(function(op) {
                    select.append('<option value="' + op.type + '">' + op.name + '</option>');
                });
            }
        },
        error: function(xhr, status, error) {
            console.error('加载操作类型失败:', error);
            showNotify('加载操作类型失败: ' + extractAjaxError(xhr, '加载失败') + '，请刷新页面重试', 'danger');
        }
    });
}

function getColumnOptions() {
    if (!currentPreviewFile) return '';
    const fileInfo = uploadedFiles.find(function(f) { return f.filename === currentPreviewFile; });
    if (!fileInfo) return '';
    let options = '';
    fileInfo.columns.forEach(function(col) {
        options += '<option value="' + col + '">' + col + '</option>';
    });
    return options;
}

// 获取累积列列表：原始列 + 前序操作新增的列
// 这样后序操作可以引用前面操作产生的新列，实现嵌套
function getAccumulatedColumns() {
    if (!currentPreviewFile) return [];
    const fileInfo = uploadedFiles.find(function(f) { return f.filename === currentPreviewFile; });
    if (!fileInfo) return [];
    let cols = fileInfo.columns.slice(); // 复制原始列

    // 遍历已添加的操作，累积新增/重命名的列
    operations.forEach(function(op) {
        if (op.type === 'calculate_column') {
            // 计算新列：新增列
            const newCol = op.new_column;
            if (newCol && cols.indexOf(newCol) === -1) {
                cols.push(newCol);
            }
        } else if (op.type === 'rename_column') {
            // 重命名列：移除旧名，加入新名
            const idx = cols.indexOf(op.column);
            if (idx !== -1) cols[idx] = op.new_name;
            else if (cols.indexOf(op.new_name) === -1) cols.push(op.new_name);
        } else if (op.type === 'delete_column') {
            // 删除列：移除
            if (op.columns) {
                op.columns.forEach(function(c) {
                    const idx = cols.indexOf(c);
                    if (idx !== -1) cols.splice(idx, 1);
                });
            }
        } else if (op.type === 'group_by') {
            // 分组聚合：结果列 = 分组列 + 聚合新列名
            cols = [];
            if (op.group_columns) {
                op.group_columns.forEach(function(c) { if (cols.indexOf(c) === -1) cols.push(c); });
            }
            if (op.agg_config) {
                op.agg_config.forEach(function(ac) {
                    const newName = ac.new_name || (ac.column + '_' + ac.function);
                    if (cols.indexOf(newName) === -1) cols.push(newName);
                });
            }
        } else if (op.type === 'merge_files') {
            // 合并文件：保留现有列 + 第二个文件的列
            const f2 = uploadedFiles.find(function(f) { return f.filename === op.second_file; });
            if (f2) {
                f2.columns.forEach(function(c) { if (cols.indexOf(c) === -1) cols.push(c); });
            }
        } else if (op.type === 'modify_column') {
            // 修改列值：列名不变
        } else if (op.type === 'regression') {
            // 回归预测：新增预测列
            const predCol = op.pred_column || (op.target_column + '_预测');
            if (cols.indexOf(predCol) === -1) cols.push(predCol);
        } else if (op.type === 'kmeans_cluster') {
            // 聚类：新增标签列
            const labelCol = op.label_column || '聚类标签';
            if (cols.indexOf(labelCol) === -1) cols.push(labelCol);
        }
    });
    return cols;
}

// 生成支持手动输入的列选择控件（datalist）
// id: 控件id, allowManual: 是否允许手动输入
function getColumnInput(id, allowManual) {
    const cols = getAccumulatedColumns();
    if (allowManual) {
        // 用 input + datalist，既能选又能手动输入（支持前序操作产生的新列）
        let html = '<input type="text" class="form-control" id="' + id + '" list="' + id + '-list" placeholder="选择或输入列名">';
        html += '<datalist id="' + id + '-list">';
        cols.forEach(function(col) {
            html += '<option value="' + col + '">' + col + '</option>';
        });
        html += '</datalist>';
        html += '<small class="text-muted">可直接输入前序操作产生的新列名</small>';
        return html;
    } else {
        let html = '<select class="form-select" id="' + id + '"><option value="">-- 请选择 --</option>';
        cols.forEach(function(col) {
            html += '<option value="' + col + '">' + col + '</option>';
        });
        html += '</select>';
        return html;
    }
}

function getColumnButtons() {
    // 使用累积列（包含前序操作产生的新列）
    const cols = getAccumulatedColumns();
    if (cols.length === 0) return '';
    let html = '<div class="d-flex flex-wrap gap-2">';
    cols.forEach(function(col) {
        // 中文列名或包含特殊字符的列名需要反引号
        const isChinese = /[\u4e00-\u9fa5]/.test(col);
        const isSpecial = /[^a-zA-Z0-9_]/.test(col);
        const displayName = (isChinese || isSpecial) ? '`' + col + '`' : col;
        html += '<button type="button" class="btn btn-sm btn-outline-primary column-btn" data-col="' + col + '">';
        html += displayName;
        html += '</button>';
    });
    html += '</div>';
    html += '<small class="text-muted d-block mt-1">点击列名按钮可自动插入到公式中（含前序操作产生的新列）</small>';
    return html;
}

function getFileOptions() {
    let options = '';
    uploadedFiles.forEach(function(f) {
        options += '<option value="' + f.filename + '">' + f.original_name + '</option>';
    });
    return options;
}

function showOperationConfig(opType) {
    const container = $('#operation-config');
    container.empty();

    let configHtml = '';

    switch(opType) {
        case 'rename_column':
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">选择要重命名的列：</label>';
            configHtml += getColumnInput('op-column', true);
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">新列名：</label>';
            configHtml += '<input type="text" class="form-control" id="op-new-name" placeholder="输入新的列名">';
            configHtml += '</div>';
            break;

        case 'delete_column':
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">选择要删除的列（可多选）：</label>';
            configHtml += '<select class="form-select" id="op-columns" multiple size="5">';
            configHtml += getAccumulatedColumns().map(function(c) { return '<option value="' + c + '">' + c + '</option>'; }).join('');
            configHtml += '</select>';
            configHtml += '<small class="text-muted">按住 Ctrl/Cmd 键可多选</small>';
            configHtml += '</div>';
            break;

        case 'filter_rows':
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">选择列：</label>';
            configHtml += getColumnInput('op-column', true);
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">条件：</label>';
            configHtml += '<select class="form-select" id="op-condition">';
            configHtml += '<option value=">">&gt; 大于</option>';
            configHtml += '<option value=">=">&gt;= 大于等于</option>';
            configHtml += '<option value="<">&lt; 小于</option>';
            configHtml += '<option value="<=">&lt;= 小于等于</option>';
            configHtml += '<option value="==">== 等于</option>';
            configHtml += '<option value="!=">!= 不等于</option>';
            configHtml += '<option value="contains">包含 (contains)</option>';
            configHtml += '</select></div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">值：</label>';
            configHtml += '<input type="text" class="form-control" id="op-value" placeholder="输入比较值">';
            configHtml += '</div>';
            break;

        case 'calculate_column':
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">新列名称：</label>';
            configHtml += '<input type="text" class="form-control" id="op-new-column" placeholder="输入新列的名称">';
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">计算方式：</label>';
            configHtml += '<select class="form-select" id="op-calc-type">';
            configHtml += '<option value="formula">使用公式</option>';
            configHtml += '<option value="function">使用函数</option>';
            configHtml += '</select></div>';
            configHtml += '<div class="mb-3" id="formula-input">';
            configHtml += '<label class="form-label">计算公式：</label>';
            configHtml += '<input type="text" class="form-control" id="op-formula" placeholder="例如: 销售数量 * 销售单价">';
            configHtml += '<small class="text-muted">支持基本数学运算 (+, -, *, /)。中文列名需用反引号</small>';
            configHtml += '</div>';
            configHtml += '<div class="mb-3" id="function-input" style="display:none;">';
            configHtml += '<label class="form-label">选择函数：</label>';
            configHtml += '<select class="form-select" id="op-function">';
            configHtml += '<option value="sum">求和 (sum)</option>';
            configHtml += '<option value="mean">平均值 (mean)</option>';
            configHtml += '<option value="max">最大值 (max)</option>';
            configHtml += '<option value="min">最小值 (min)</option>';
            configHtml += '<option value="count">计数 (count)</option>';
            configHtml += '<option value="upper">转换为大写 (upper)</option>';
            configHtml += '<option value="lower">转换为小写 (lower)</option>';
            configHtml += '<option value="len">计算长度 (len)</option>';
            configHtml += '<option value="strip">去除空格 (strip)</option>';
            configHtml += '</select></div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">可用的列（点击插入到公式中）：</label>';
            configHtml += '<div id="column-buttons-container">';
            configHtml += getColumnButtons();
            configHtml += '</div>';
            configHtml += '</div>';
            break;

        case 'modify_column':
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">选择要修改的列：</label>';
            configHtml += getColumnInput('op-column', true);
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">修改方式：</label>';
            configHtml += '<select class="form-select" id="op-modify-type">';
            configHtml += '<option value="replace">批量替换</option>';
            configHtml += '<option value="function">应用函数</option>';
            configHtml += '<option value="condition">条件修改</option>';
            configHtml += '</select></div>';
            configHtml += '<div id="modify-replace" class="modify-sub">';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">查找内容：</label>';
            configHtml += '<input type="text" class="form-control" id="op-find" placeholder="要查找的值">';
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">替换为：</label>';
            configHtml += '<input type="text" class="form-control" id="op-replace" placeholder="替换后的值（留空表示删除）">';
            configHtml += '</div>';
            configHtml += '</div>';
            configHtml += '<div id="modify-function" class="modify-sub" style="display:none;">';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">选择函数：</label>';
            configHtml += '<select class="form-select" id="op-function">';
            configHtml += '<option value="upper">转换为大写</option>';
            configHtml += '<option value="lower">转换为小写</option>';
            configHtml += '<option value="strip">去除空格</option>';
            configHtml += '<option value="title">首字母大写</option>';
            configHtml += '<option value="len">计算长度</option>';
            configHtml += '<option value="round">四舍五入(2位)</option>';
            configHtml += '<option value="abs">绝对值</option>';
            configHtml += '<option value="int">转换为整数</option>';
            configHtml += '<option value="float">转换为浮点数</option>';
            configHtml += '</select></div>';
            configHtml += '</div>';
            configHtml += '<div id="modify-condition" class="modify-sub" style="display:none;">';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">条件列：</label>';
            configHtml += getColumnInput('op-cond-column', true);
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">条件：</label>';
            configHtml += '<input type="text" class="form-control" id="op-cond-expr" placeholder="例如: > 100 或 == 北京">';
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">满足条件时设置为：</label>';
            configHtml += '<input type="text" class="form-control" id="op-cond-value" placeholder="新值">';
            configHtml += '</div>';
            configHtml += '</div>';
            // 绑定修改方式切换事件
            setTimeout(function() {
                $('#op-modify-type').on('change', function() {
                    const mt = $(this).val();
                    $('.modify-sub').hide();
                    if (mt === 'replace') $('#modify-replace').show();
                    else if (mt === 'function') $('#modify-function').show();
                    else if (mt === 'condition') $('#modify-condition').show();
                });
            }, 50);
            break;

        case 'merge_files':
            if (uploadedFiles.length < 2) {
                configHtml = '<div class="alert alert-warning">请先上传至少2个文件</div>';
            } else {
                configHtml = '<div class="mb-3">';
                configHtml += '<label class="form-label">选择要合并的第二个文件：</label>';
                configHtml += '<select class="form-select" id="op-second-file">';
                configHtml += '<option value="">-- 请选择 --</option>';
                configHtml += getFileOptions();
                configHtml += '</select></div>';
                configHtml += '<div class="mb-3">';
                configHtml += '<label class="form-label">合并类型：</label>';
                configHtml += '<select class="form-select" id="op-merge-type">';
                configHtml += '<option value="inner">内连接 (inner)</option>';
                configHtml += '<option value="left">左连接 (left)</option>';
                configHtml += '<option value="right">右连接 (right)</option>';
                configHtml += '<option value="outer">外连接 (outer)</option>';
                configHtml += '</select></div>';
                configHtml += '<div class="mb-3">';
                configHtml += '<label class="form-label">合并的列（两个文件共有的列名）：</label>';
                configHtml += '<input type="text" class="form-control" id="op-merge-column" placeholder="输入列名">';
                configHtml += '</div>';
            }
            break;

        case 'group_by':
            // 分组列选择（多选，使用累积列）
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">分组列（可多选）：</label>';
            configHtml += '<select class="form-select" id="op-group-columns" multiple size="5">';
            configHtml += getAccumulatedColumns().map(function(c) { return '<option value="' + c + '">' + c + '</option>'; }).join('');
            configHtml += '</select>';
            configHtml += '<small class="text-muted">按住 Ctrl/Cmd 键可多选</small>';
            configHtml += '</div>';
            // 聚合配置区（动态添加多行）
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">聚合配置：</label>';
            configHtml += '<div id="agg-config-list"></div>';
            configHtml += '<button type="button" class="btn btn-sm btn-outline-success mt-1" id="btn-add-agg">+ 添加聚合</button>';
            configHtml += '</div>';
            break;

        case 'regression':
            // 回归预测
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">自变量列（特征，可多选）：</label>';
            configHtml += '<select class="form-select" id="op-feature-columns" multiple size="5">';
            configHtml += getAccumulatedColumns().map(function(c) { return '<option value="' + c + '">' + c + '</option>'; }).join('');
            configHtml += '</select>';
            configHtml += '<small class="text-muted">选择一个或多个数值列作为自变量 X</small>';
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">因变量列（目标 Y）：</label>';
            configHtml += getColumnInput('op-target-column', true);
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">预测值列名：</label>';
            configHtml += '<input type="text" class="form-control" id="op-pred-column" placeholder="留空则自动命名（目标列_预测）">';
            configHtml += '</div>';
            configHtml += '<div class="form-check mb-3">';
            configHtml += '<input type="checkbox" class="form-check-input" id="op-show-info" checked>';
            configHtml += '<label class="form-check-label" for="op-show-info">输出模型信息（R²、系数、截距）到控制台</label>';
            configHtml += '</div>';
            break;

        case 'kmeans_cluster':
            // K-Means 聚类
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">聚类特征列（可多选）：</label>';
            configHtml += '<select class="form-select" id="op-feature-columns" multiple size="5">';
            configHtml += getAccumulatedColumns().map(function(c) { return '<option value="' + c + '">' + c + '</option>'; }).join('');
            configHtml += '</select>';
            configHtml += '<small class="text-muted">选择用于聚类的数值列，会自动标准化</small>';
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">聚类数量 K：</label>';
            configHtml += '<input type="number" class="form-control" id="op-n-clusters" value="3" min="2" max="20">';
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">集群标签列名：</label>';
            configHtml += '<input type="text" class="form-control" id="op-label-column" value="集群标签" placeholder="集群标签">';
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">自定义标签名（逗号分隔，可选）：</label>';
            configHtml += '<input type="text" class="form-control" id="op-custom-labels" placeholder="例如: 高,中,低 或 优,良,差">';
            configHtml += '<small class="text-muted">留空则使用默认标签名「簇0」「簇1」...</small>';
            configHtml += '</div>';
            break;

        case 'map_values':
            configHtml = '<div class="mb-3">';
            configHtml += '<label class="form-label">选择要映射的列：</label>';
            configHtml += getColumnInput('op-column', true);
            configHtml += '</div>';
            configHtml += '<div class="mb-3">';
            configHtml += '<label class="form-label">键值对映射：</label>';
            configHtml += '<small class="text-muted d-block mb-1">原始值 → 映射后的值（未匹配的保持原值）</small>';
            configHtml += '<div id="kv-pairs-container">';
            configHtml += '<div class="input-group input-group-sm mb-1"><span class="input-group-text">1.</span><input type="text" class="form-control kv-key" placeholder="原始值"><span class="input-group-text">→</span><input type="text" class="form-control kv-value" placeholder="映射为"></div>';
            configHtml += '</div>';
            configHtml += '<button type="button" class="btn btn-sm btn-outline-success mt-1" id="btn-add-kv">+ 添加映射</button>';
            configHtml += '</div>';
            break;
    }

    container.html(configHtml);
    container.show();

    // 绑定列名按钮点击事件
    setTimeout(function() {
        $('.column-btn').off('click').on('click', function() {
            const colName = $(this).data('col');
            const isChinese = /[\u4e00-\u9fa5]/.test(colName);
            const isSpecial = /[^a-zA-Z0-9_]/.test(colName);
            const insertText = (isChinese || isSpecial) ? '`' + colName + '`' : colName;
            const formulaInput = $('#op-formula');
            const currentVal = formulaInput.val();
            const cursorPos = formulaInput[0].selectionStart || currentVal.length;
            const newVal = currentVal.substring(0, cursorPos) + insertText + currentVal.substring(cursorPos);
            formulaInput.val(newVal);
            formulaInput.focus();
        });

        // 绑定计算方式切换事件
        $('#op-calc-type').off('change').on('change', function() {
            const ct = $(this).val();
            if (ct === 'formula') {
                $('#formula-input').show();
                $('#function-input').hide();
            } else {
                $('#formula-input').hide();
                $('#function-input').show();
            }
        });

        // 绑定 group_by 的添加聚合按钮
        $('#btn-add-agg').off('click').on('click', addAggRow);
        if ($('#agg-config-list').children().length === 0) {
            addAggRow();
        }

        // 绑定 map_values 的添加映射按钮
        $('#btn-add-kv').off('click').on('click', function() {
            const list = $('#kv-pairs-container');
            const idx = list.children().length + 1;
            const row = $('<div class="input-group input-group-sm mb-1">' +
                '<span class="input-group-text">' + idx + '.</span>' +
                '<input type="text" class="form-control kv-key" placeholder="原始值">' +
                '<span class="input-group-text">→</span>' +
                '<input type="text" class="form-control kv-value" placeholder="映射为">' +
                '<button class="btn btn-outline-danger btn-sm" onclick="$(this).parent().remove()">×</button>' +
                '</div>');
            list.append(row);
        });
    }, 50);
}

function addAggRow() {
    const list = $('#agg-config-list');
    const idx = list.children().length;
    const rowId = 'agg-row-' + idx;
    const accCols = getAccumulatedColumns();
    let colOptions = accCols.map(function(c) { return '<option value="' + c + '">' + c + '</option>'; }).join('');
    let html = '<div class="row g-2 mb-2" id="' + rowId + '">';
    html += '<div class="col-4">';
    html += '<select class="form-select form-select-sm agg-column">';
    html += colOptions;
    html += '</select>';
    html += '</div>';
    html += '<div class="col-3">';
    html += '<select class="form-select form-select-sm agg-function">';
    html += '<option value="sum">求和</option>';
    html += '<option value="mean">平均值</option>';
    html += '<option value="max">最大值</option>';
    html += '<option value="min">最小值</option>';
    html += '<option value="count">计数</option>';
    html += '<option value="first">第一个</option>';
    html += '<option value="last">最后一个</option>';
    html += '<option value="median">中位数</option>';
    html += '<option value="std">标准差</option>';
    html += '<option value="var">方差</option>';
    html += '<option value="nunique">唯一值数</option>';
    html += '</select>';
    html += '</div>';
    html += '<div class="col-4">';
    html += '<input type="text" class="form-control form-control-sm agg-newname" placeholder="新列名（可选）">';
    html += '</div>';
    html += '<div class="col-1">';
    html += '<button type="button" class="btn btn-sm btn-outline-danger" onclick="$(\'#' + rowId + '\').remove();">X</button>';
    html += '</div>';
    html += '<small class="text-muted col-12">列 | 函数 | 新列名</small>';
    html += '</div>';
    list.append(html);
}

function uploadFiles() {
    const fileInput = $('#file-input')[0];
    if (!fileInput.files || fileInput.files.length === 0) {
        showNotify('请选择文件', 'warning');
        return;
    }

    const formData = new FormData();
    for (let i = 0; i < fileInput.files.length; i++) {
        formData.append('files', fileInput.files[i]);
    }
    if (sessionId) {
        formData.append('session_id', sessionId);
    }

    const btn = $('#btn-upload');
    btn.prop('disabled', true).text('上传中...');

    $.ajax({
        url: '/upload',
        type: 'POST',
        data: formData,
        processData: false,
        contentType: false,
        success: function(response) {
            if (response.success) {
                if (response.session_id) {
                    sessionId = response.session_id;
                }
                // 后端返回的是 session 内所有文件，直接替换而非追加，避免重复
                uploadedFiles = response.files;
                renderFileList();
                fileInput.value = '';
                btn.text('上传文件');
                showNotify('上传成功！当前共 ' + response.files.length + ' 个文件', 'success');
                // 上传后刷新最近文件列表
                loadRecentFiles();
            } else {
                showNotify('上传失败: ' + (response.error || '未知错误'), 'danger');
            }
        },
        error: function(xhr, status, error) {
            showNotify('上传失败: ' + extractAjaxError(xhr, '上传失败'), 'danger');
            console.error(xhr.responseText);
        },
        complete: function() {
            btn.prop('disabled', false).text('上传文件');
        }
    });
}

// ===== 最近上传过的文件：列表展示 + 一键选用 =====

// 拉取 uploads 目录中最近修改的 5 个文件，渲染到"最近文件"区块
function loadRecentFiles() {
    $.ajax({
        url: '/recent_files',
        type: 'GET',
        success: function(response) {
            renderRecentFiles(response.files || []);
        },
        error: function(xhr) {
            // 静默失败，不影响主流程
            console.warn('加载最近文件失败:', extractAjaxError(xhr, '加载失败'));
        }
    });
}

function renderRecentFiles(files) {
    const section = $('#recent-files-section');
    const list = $('#recent-files-list');
    list.empty();

    if (!files || files.length === 0) {
        section.hide();
        return;
    }

    section.show();
    files.forEach(function(f) {
        // 已在当前会话里的文件标记一下，避免重复加入
        const inSession = uploadedFiles.some(function(uf) { return uf.filename === f.filename; });
        const displayName = f.original_name || f.filename;
        const shortName = displayName.length > 20 ? displayName.substring(0, 18) + '...' : displayName;

        const item = $('<button type="button" class="list-group-item list-group-item-action d-flex justify-content-between align-items-center py-2"></button>');
        const left = $('<div class="text-start"></div>');
        left.append('<div class="small fw-bold">' + escapeHtml(shortName) + '</div>');
        left.append('<div class="small text-muted">' + f.rows + ' 行 · ' + f.column_count + ' 列 · ' + (f.mtime || '') + '</div>');
        item.append(left);

        if (inSession) {
            item.append('<span class="badge bg-success">已加入</span>');
            item.prop('disabled', true).addClass('disabled');
        } else {
            item.append('<span class="badge bg-primary">使用</span>');
        }

        item.on('click', function() {
            if (inSession) return;
            useExistingFile(f.filename);
        });
        list.append(item);
    });
}

// 把 uploads 中已有的文件加入当前会话
function useExistingFile(filename) {
    $.ajax({
        url: '/use_existing_file',
        type: 'POST',
        contentType: 'application/json',
        data: JSON.stringify({
            filename: filename,
            session_id: sessionId
        }),
        success: function(response) {
            if (response.success) {
                sessionId = response.session_id;
                uploadedFiles = response.files;
                renderFileList();
                // 刷新最近文件列表（把刚加入的标记为"已加入"）
                loadRecentFiles();
                showNotify(response.message || '已加入会话', 'success');
            } else {
                showNotify('加入失败: ' + (response.error || '未知错误'), 'danger');
            }
        },
        error: function(xhr) {
            showNotify('加入失败: ' + extractAjaxError(xhr, '加入失败'), 'danger');
        }
    });
}

function renderFileList() {
    const list = $('#file-list');
    list.empty();
    if (uploadedFiles.length === 0) {
        list.hide();
        $('#step-operations').hide();
        $('#step-process').hide();
        return;
    }
    list.show();
    list.append('<h6>已上传的文件：</h6>');
    const ul = $('<ul class="list-group"></ul>');
    uploadedFiles.forEach(function(f) {
        const li = $('<li class="list-group-item d-flex justify-content-between align-items-center"></li>');
        const displayName = f.original_name || f.filename;
        const nameSpan = $('<span></span>').text(displayName + ' (' + f.rows + ' 行, ' + f.columns.length + ' 列)');
        const btnGroup = $('<div class="btn-group btn-group-sm"></div>');
        const previewBtn = $('<button class="btn btn-outline-primary">预览</button>');
        previewBtn.on('click', function() { previewFile(f.filename); });
        const delBtn = $('<button class="btn btn-outline-danger">删除</button>');
        delBtn.on('click', function() { deleteFile(f.filename); });
        btnGroup.append(previewBtn).append(delBtn);
        li.append(nameSpan).append(btnGroup);
        ul.append(li);
    });
    list.append(ul);

    // 显示步骤2和步骤3
    $('#step-operations').show();
    $('#step-process').show();

    // 自动预览第一个文件
    if (uploadedFiles.length > 0) {
        // 预览所有未缓存的文件
        uploadedFiles.forEach(function(f) {
            if (!previewCache[f.filename]) {
                previewFile(f.filename);
            }
        });
        // 如果当前没有选中的文件，选第一个
        if (!currentPreviewFile || !uploadedFiles.find(f => f.filename === currentPreviewFile)) {
            currentPreviewFile = uploadedFiles[0].filename;
        }
        renderPreviewTabs();
    }
}

function previewFile(filename) {
    $.ajax({
        url: '/preview/' + encodeURIComponent(filename),
        type: 'GET',
        dataType: 'json',
        success: function(response) {
            if (response.error) {
                showNotify('预览失败: ' + response.error, 'danger');
                console.error('预览失败: ' + response.error);
                return;
            }
            // 缓存数据
            previewCache[filename] = response;
            // 如果当前正在显示这个文件，或没有选中文件，则渲染
            if (currentPreviewFile === filename || !currentPreviewFile) {
                currentPreviewFile = filename;
                renderPreviewTabs();
            }
        },
        error: function(xhr, status, error) {
            const msg = extractAjaxError(xhr, '预览失败');
            showNotify('预览文件失败: ' + msg, 'danger');
            console.error('Preview error:', error, xhr.responseText);
        }
    });
}

function renderPreviewTabs() {
    const container = $('#preview-container');
    container.empty();

    if (uploadedFiles.length === 0) {
        container.html('<p class="text-muted text-center">请先上传Excel文件</p>');
        return;
    }

    // 生成 Tab 导航
    let tabNavHtml = '<ul class="nav nav-tabs" id="preview-tabs" role="tablist">';
    uploadedFiles.forEach(function(f, i) {
        const isActive = f.filename === currentPreviewFile;
        const displayName = f.original_name || f.filename;
        // 文件名太长则截断
        const shortName = displayName.length > 15 ? displayName.substring(0, 13) + '...' : displayName;
        tabNavHtml += '<li class="nav-item" role="presentation">';
        tabNavHtml += '<button class="nav-link ' + (isActive ? 'active' : '') + '" data-filename="' + f.filename + '" type="button">' + shortName;
        tabNavHtml += ' <span class="badge bg-secondary">' + f.rows + '行</span>';
        tabNavHtml += '</button></li>';
    });
    tabNavHtml += '</ul>';
    container.append(tabNavHtml);

    // 生成 Tab 内容区
    const tabContent = $('<div class="tab-content mt-2" id="preview-tab-content"></div>');
    container.append(tabContent);

    // 渲染当前文件的数据
    const data = previewCache[currentPreviewFile];
    if (!data) {
        tabContent.html('<p class="text-muted">加载中...</p>');
        return;
    }

    renderSinglePreview(tabContent, data);

    // 绑定 Tab 切换事件
    $('#preview-tabs .nav-link').on('click', function(e) {
        e.preventDefault();
        const filename = $(this).data('filename');
        currentPreviewFile = filename;
        renderPreviewTabs();
    });
}

function renderSinglePreview(container, data) {
    const title = $('<h6 class="text-muted mb-2"></h6>').text(data.filename + ' (前 ' + data.preview_rows + ' 行，共 ' + data.total_rows + ' 行)');
    container.append(title);

    if (!data.columns || data.columns.length === 0) {
        container.append('<p class="text-muted">无数据</p>');
        return;
    }

    let tableHtml = '<div class="table-responsive" style="max-height: 550px; overflow-y: auto;"><table class="table table-sm table-bordered table-hover"><thead class="sticky-top"><tr>';
    data.columns.forEach(function(col) {
        const safeCol = String(col).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        tableHtml += '<th class="bg-light">' + safeCol + '</th>';
    });
    tableHtml += '</tr></thead><tbody>';

    data.data.forEach(function(row) {
        tableHtml += '<tr>';
        data.columns.forEach(function(col) {
            let val = row[col];
            if (val === null || val === undefined) {
                val = '';
            }
            const safeVal = String(val).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            tableHtml += '<td>' + safeVal + '</td>';
        });
        tableHtml += '</tr>';
    });
    tableHtml += '</tbody></table></div>';
    container.append(tableHtml);

    // 如果已有操作配置，重新渲染
    if ($('#operation-type').val()) {
        showOperationConfig($('#operation-type').val());
    }
}

function deleteFile(filename) {
    if (!confirm('确定要删除这个文件吗？')) return;
    $.ajax({
        url: '/delete_file/' + encodeURIComponent(filename),
        type: 'DELETE',
        success: function(response) {
            if (response.success) {
                uploadedFiles = uploadedFiles.filter(function(f) { return f.filename !== filename; });
                delete previewCache[filename];
                if (currentPreviewFile === filename) {
                    currentPreviewFile = uploadedFiles.length > 0 ? uploadedFiles[0].filename : null;
                }
                renderFileList();
                renderPreviewTabs();
                showNotify('文件已删除', 'success');
                // 删除后刷新最近文件列表
                loadRecentFiles();
            } else {
                showNotify('删除失败: ' + (response.error || '未知错误'), 'danger');
            }
        },
        error: function(xhr, status, error) {
            showNotify('删除失败: ' + extractAjaxError(xhr, '删除失败'), 'danger');
        }
    });
}

function addOperation() {
    const opType = $('#operation-type').val();
    if (!opType) {
        showNotify('请选择操作类型', 'warning');
        return;
    }

    const operation = { type: opType };

    switch(opType) {
        case 'rename_column':
            const col = $('#op-column').val();
            const newName = $('#op-new-name').val();
            if (!col || !newName) { showNotify('请填写完整的配置信息', 'warning'); return; }
            operation.column = col;
            operation.new_name = newName;
            operation.description = '重命名列: ' + col + ' -> ' + newName;
            break;

        case 'delete_column':
            const cols = $('#op-columns').val();
            if (!cols || cols.length === 0) { showNotify('请选择要删除的列', 'warning'); return; }
            operation.columns = cols;
            operation.description = '删除列: ' + cols.join(', ');
            break;

        case 'filter_rows':
            const fcol = $('#op-column').val();
            const cond = $('#op-condition').val();
            const val = $('#op-value').val();
            if (!fcol || !val) { showNotify('请填写完整的配置信息', 'warning'); return; }
            operation.column = fcol;
            operation.condition = cond;
            operation.value = val;
            operation.description = '过滤: ' + fcol + ' ' + cond + ' ' + val;
            break;

        case 'calculate_column':
            const newCol = $('#op-new-column').val();
            const calcType = $('#op-calc-type').val();
            if (!newCol) { showNotify('请填写新列名称', 'warning'); return; }
            operation.new_column = newCol;
            operation.calc_type = calcType;
            if (calcType === 'formula') {
                const formula = $('#op-formula').val();
                if (!formula) { showNotify('请填写计算公式', 'warning'); return; }
                operation.formula = formula;
                operation.description = '计算新列: ' + newCol + ' = ' + formula;
            } else {
                const func = $('#op-function').val();
                operation.function = func;
                operation.description = '计算新列: ' + newCol + ' = ' + func + '(列)';
            }
            break;

        case 'modify_column':
            const mcol = $('#op-column').val();
            if (!mcol) { showNotify('请选择要修改的列', 'warning'); return; }
            operation.column = mcol;
            const mtype = $('#op-modify-type').val();
            operation.modify_type = mtype;
            if (mtype === 'replace') {
                const find = $('#op-find').val();
                const replace = $('#op-replace').val();
                if (find === '') { showNotify('请输入查找内容', 'warning'); return; }
                operation.find = find;
                operation.replace = replace;
                operation.description = '修改列 ' + mcol + ': 替换 ' + find + ' -> ' + replace;
            } else if (mtype === 'function') {
                operation.function = $('#op-function').val();
                operation.description = '修改列 ' + mcol + ': 应用函数 ' + operation.function;
            } else if (mtype === 'condition') {
                const condCol = $('#op-cond-column').val();
                const condExpr = $('#op-cond-expr').val();
                const condVal = $('#op-cond-value').val();
                if (!condCol || !condExpr) { showNotify('请填写条件信息', 'warning'); return; }
                operation.cond_column = condCol;
                operation.cond_expr = condExpr;
                operation.cond_value = condVal;
                operation.description = '修改列 ' + mcol + ': 当 ' + condCol + condExpr + ' 时设为 ' + condVal;
            }
            break;

        case 'merge_files':
            if (uploadedFiles.length < 2) { showNotify('请先上传至少2个文件', 'warning'); return; }
            const secondFile = $('#op-second-file').val();
            const mergeType = $('#op-merge-type').val();
            const mergeCol = $('#op-merge-column').val();
            if (!secondFile || !mergeCol) { showNotify('请填写完整的配置信息', 'warning'); return; }
            operation.second_file = secondFile;
            operation.merge_type = mergeType;
            operation.merge_column = mergeCol;
            operation.description = '合并文件: ' + mergeType + ' on ' + mergeCol;
            break;

        case 'group_by':
            const groupCols = $('#op-group-columns').val();
            if (!groupCols || groupCols.length === 0) { showNotify('请选择至少一个分组列', 'warning'); return; }
            const aggRows = $('#agg-config-list .row');
            if (aggRows.length === 0) { showNotify('请至少添加一个聚合配置', 'warning'); return; }
            const aggConfig = [];
            let aggDesc = [];
            aggRows.each(function() {
                const col = $(this).find('.agg-column').val();
                const func = $(this).find('.agg-function').val();
                const newName = $(this).find('.agg-newname').val().trim();
                if (col && func) {
                    aggConfig.push({ column: col, function: func, new_name: newName });
                    const funcNames = {sum:'求和',mean:'平均',max:'最大',min:'最小',count:'计数',first:'首个',last:'末个',median:'中位',std:'标准差',var:'方差',nunique:'唯一数'};
                    aggDesc.push(col + '.' + (funcNames[func] || func));
                }
            });
            if (aggConfig.length === 0) { showNotify('请填写完整的聚合配置', 'warning'); return; }
            operation.group_columns = groupCols;
            operation.agg_config = aggConfig;
            operation.description = '分组[' + groupCols.join(',') + '] 聚合: ' + aggDesc.join(', ');
            break;

        case 'regression':
            const featCols = $('#op-feature-columns').val();
            const targetCol = $('#op-target-column').val();
            const predCol = $('#op-pred-column').val().trim();
            const showInfo = $('#op-show-info').is(':checked');
            if (!featCols || featCols.length === 0) { showNotify('请选择至少一个自变量列', 'warning'); return; }
            if (!targetCol) { showNotify('请选择因变量列', 'warning'); return; }
            operation.feature_columns = featCols;
            operation.target_column = targetCol;
            operation.pred_column = predCol;
            operation.show_model_info = showInfo;
            operation.description = '回归预测: ' + featCols.join('+') + ' -> ' + targetCol;
            break;

        case 'kmeans_cluster':
            const kmFeatCols = $('#op-feature-columns').val();
            const nClusters = parseInt($('#op-n-clusters').val()) || 3;
            const labelCol = $('#op-label-column').val().trim() || '聚类标签';
            const customLabels = $('#op-custom-labels').val().trim() || '';
            if (!kmFeatCols || kmFeatCols.length === 0) { showNotify('请选择至少一个聚类特征列', 'warning'); return; }
            operation.feature_columns = kmFeatCols;
            operation.n_clusters = nClusters;
            operation.label_column = labelCol;
            operation.custom_labels = customLabels;
            operation.description = 'K-Means聚类(K=' + nClusters + '): ' + kmFeatCols.join('+') + (customLabels ? ' [' + customLabels + ']' : '');
            break;

        case 'map_values':
            const mvCol = $('#op-column').val();
            if (!mvCol) { showNotify('请选择要映射的列', 'warning'); return; }
            const kvPairs = [];
            $('#kv-pairs-container .input-group').each(function() {
                const key = $(this).find('.kv-key').val() || '';
                const value = $(this).find('.kv-value').val() || '';
                if (key) kvPairs.push({ key: key, value: value });
            });
            if (kvPairs.length === 0) { showNotify('请至少添加一个映射键值对', 'warning'); return; }
            operation.column = mvCol;
            operation.kv_pairs = kvPairs;
            operation.description = '列值映射: ' + mvCol + ' (' + kvPairs.length + '对)';
            break;
    }

    operations.push(operation);
    renderOperations();
    // 清空当前操作配置，准备添加下一个操作
    $('#operation-type').val('');
    $('#operation-config').hide().empty();
    showNotify('操作已添加！可继续添加下一个操作（可用列已更新）', 'success');
}

function renderOperations() {
    const list = $('#operations-list');
    list.empty();
    if (operations.length === 0) {
        $('#added-operations').hide();
        $('#btn-process').prop('disabled', true);
        return;
    }
    $('#added-operations').show();
    operations.forEach(function(op, index) {
        const li = $('<li class="list-group-item d-flex justify-content-between align-items-center"></li>');
        const desc = $('<span></span>').text((index + 1) + '. ' + op.description);
        const delBtn = $('<button class="btn btn-sm btn-outline-danger">删除</button>');
        delBtn.on('click', function() {
            operations.splice(index, 1);
            renderOperations();
            // 删除操作后，重新渲染当前操作配置，更新可用列
            const currentOpType = $('#operation-type').val();
            if (currentOpType) {
                showOperationConfig(currentOpType);
            }
        });
        li.append(desc).append(delBtn);
        list.append(li);
    });
    $('#btn-process').prop('disabled', false);

    // 操作列表变化后，重新渲染当前操作配置，更新可用列
    const currentOpType = $('#operation-type').val();
    if (currentOpType) {
        showOperationConfig(currentOpType);
    }
}

function processFiles() {
    if (operations.length === 0) {
        showNotify('请先添加操作', 'warning');
        return;
    }
    if (uploadedFiles.length === 0) {
        showNotify('请先上传文件', 'warning');
        return;
    }

    const btn = $('#btn-process');
    btn.prop('disabled', true).text('处理中...');

    $.ajax({
        url: '/process',
        type: 'POST',
        contentType: 'application/json',
        data: JSON.stringify({
            operations: operations,
            main_file: currentPreviewFile || uploadedFiles[0].filename,
            session_id: sessionId
        }),
        success: function(response) {
            if (response.success) {
                resultData = response;
                codeData = response.code;
                showNotify('处理完成！生成 ' + response.result_rows + ' 行 × ' + response.result_cols + ' 列', 'success');
                showResult(response);
            } else {
                showNotify('处理失败: ' + (response.error || '未知错误'), 'danger');
            }
        },
        error: function(xhr, status, error) {
            const msg = extractAjaxError(xhr, '处理失败');
            showNotify('处理失败: ' + msg, 'danger');
            console.error('Process error:', xhr.responseText);
        },
        complete: function() {
            btn.prop('disabled', false).text('开始处理');
        }
    });
}

function showResult(data) {
    $('#result-filename').text(data.result_filename);
    $('#result-rows').text(data.result_rows);
    $('#result-cols').text(data.result_cols);

    // 显示代码
    let codePreview = data.code || '';
    if (codePreview.length > 3000) {
        codePreview = codePreview.substring(0, 3000) + '\n\n... (代码较长，已截断，请下载查看完整内容)';
    }
    $('#code-preview code').text(codePreview);

    // 显示结果预览表格（如果有 preview_data）
    const previewDiv = $('#result-preview-data');
    previewDiv.empty();
    if (data.preview_data && data.preview_data.length > 0) {
        let html = '<table class="table table-sm table-bordered table-hover"><thead class="sticky-top"><tr>';
        data.preview_columns.forEach(function(col) {
            const safeCol = String(col).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            html += '<th class="bg-light">' + safeCol + '</th>';
        });
        html += '</tr></thead><tbody>';
        data.preview_data.forEach(function(row) {
            html += '<tr>';
            data.preview_columns.forEach(function(col) {
                let val = row[col];
                if (val === null || val === undefined) val = '';
                const safeVal = String(val).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                html += '<td>' + safeVal + '</td>';
            });
            html += '</tr>';
        });
        html += '</tbody></table>';
        previewDiv.html(html);
    } else {
        previewDiv.html('<p class="text-muted">点击下方按钮下载结果文件查看完整数据</p>');
    }

    // 绑定 Tab 切换
    $('#result-tabs .nav-link').off('click').on('click', function() {
        $('#result-tabs .nav-link').removeClass('active');
        $(this).addClass('active');
        const tab = $(this).data('result-tab');
        if (tab === 'preview') {
            $('#result-preview-panel').show();
            $('#result-code-panel').hide();
        } else {
            $('#result-preview-panel').hide();
            $('#result-code-panel').show();
        }
    });

    $('#result-modal').modal('show');
}

function downloadResult() {
    if (!resultData) { showNotify('没有可下载的结果', 'warning'); return; }
    window.location.href = '/download_result';
}

function downloadCode() {
    if (!codeData) { showNotify('没有可下载的代码', 'warning'); return; }
    const blob = new Blob([codeData], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'excel_processing_code.py';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function resetPage() {
    if (!confirm('确定要重新开始吗？所有文件和操作将被清空。')) return;
    $.ajax({
        url: '/reset',
        type: 'POST',
        success: function(response) {
            if (response.success) {
                uploadedFiles = [];
                operations = [];
                currentPreviewFile = null;
                previewCache = {};
                resultData = null;
                codeData = null;
                sessionId = null;
                renderFileList();
                renderOperations();
                $('#preview-container').html('<p class="text-muted text-center">请先上传Excel文件</p>');
                $('#operation-type').val('');
                $('#operation-config').hide().empty();
                $('#file-input').val('');
                $('#btn-upload').prop('disabled', false);
                $('#result-modal').modal('hide');
                showNotify('已重置，可重新开始', 'info');
            } else {
                showNotify('重置失败: ' + (response.error || '未知错误'), 'danger');
            }
        },
        error: function(xhr) {
            showNotify('重置失败: ' + extractAjaxError(xhr, '重置失败'), 'danger');
        }
    });
}
