import ast
import posixpath

NAME = 'imports'
dotted = common.dotted


def catches_import_error(node):
    if node is None:
        return True
    if isinstance(node, ast.Tuple):
        return any(catches_import_error(item) for item in node.elts)
    return isinstance(node, ast.Name) and node.id in (
        'ImportError', 'ModuleNotFoundError', 'Exception', 'BaseException')


def optional_imports(tree):
    optional = set()
    def visit(node, protected=False):
        if protected and isinstance(node, (ast.Import, ast.ImportFrom, ast.Call)):
            optional.add(node)
        if isinstance(node, ast.Try):
            catches = any(catches_import_error(handler.type) for handler in node.handlers)
            for child in node.body:
                visit(child, protected or catches)
            for child in [*node.handlers, *node.orelse, *node.finalbody]:
                visit(child, protected)
        else:
            for child in common.children(node):
                visit(child, protected)
    visit(tree)
    return optional


def _resolve_path_expr(node, file_dir, constants):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        value = node.value
        if value.startswith('/') or value.startswith('~'):
            return None
        return posixpath.normpath(posixpath.join(file_dir, value))
    if isinstance(node, ast.Name):
        if node.id == '__file__':
            return None
        return constants.get(node.id)
    if isinstance(node, ast.Call):
        name = dotted(node.func)
        if name == 'str' and len(node.args) == 1:
            return _resolve_path_expr(node.args[0], file_dir, constants)
        if name in ('Path', 'pathlib.Path') and len(node.args) == 1:
            arg = node.args[0]
            if isinstance(arg, ast.Name) and arg.id == '__file__':
                return '__FILE__'
            return _resolve_path_expr(arg, file_dir, constants)
        if name == 'os.path.dirname' and len(node.args) == 1:
            arg = node.args[0]
            if isinstance(arg, ast.Name) and arg.id == '__file__':
                return file_dir or '.'
            inner = _resolve_path_expr(arg, file_dir, constants)
            if inner == '__FILE__':
                return file_dir or '.'
            if inner:
                return posixpath.dirname(inner) or '.'
        if name in ('os.path.abspath', 'os.path.realpath') and len(node.args) == 1:
            return _resolve_path_expr(node.args[0], file_dir, constants)
        if name == 'os.path.join' and node.args:
            parts = []
            for arg in node.args:
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                    parts.append(arg.value)
                else:
                    resolved = _resolve_path_expr(arg, file_dir, constants)
                    if not resolved or resolved == '__FILE__':
                        return None
                    parts.append(resolved)
            return posixpath.normpath(posixpath.join(*parts))
        if isinstance(node.func, ast.Attribute) and node.func.attr == 'resolve' and not node.args:
            return _resolve_path_expr(node.func.value, file_dir, constants)
        if isinstance(node.func, ast.Attribute) and node.func.attr == 'joinpath' and node.args:
            base = _resolve_path_expr(node.func.value, file_dir, constants)
            if not base or base == '__FILE__':
                return None
            parts = [base]
            for arg in node.args:
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                    parts.append(arg.value)
                else:
                    return None
            return posixpath.normpath(posixpath.join(*parts))
    if isinstance(node, ast.Attribute) and node.attr == 'parent':
        base = _resolve_path_expr(node.value, file_dir, constants)
        if base == '__FILE__':
            return file_dir or '.'
        if base:
            return posixpath.dirname(base) or '.'
    if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Attribute) and node.value.attr == 'parents':
        base = _resolve_path_expr(node.value.value, file_dir, constants)
        idx = node.slice.value if isinstance(node.slice, ast.Constant) and isinstance(node.slice.value, int) else None
        if base and idx is not None and 0 <= idx <= 6:
            cur = file_dir if base == '__FILE__' else base
            for _ in range(idx):
                cur = posixpath.dirname(cur) if cur else '.'
            return cur or '.'
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        left = _resolve_path_expr(node.left, file_dir, constants)
        if left and left != '__FILE__' and isinstance(node.right, ast.Constant) and isinstance(node.right.value, str):
            return posixpath.normpath(posixpath.join(left, node.right.value))
    return None


def _path_constants(tree, file_dir):
    constants = {}
    for stmt in getattr(tree, 'body', []):
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            val = _resolve_path_expr(stmt.value, file_dir, constants)
            if val and val != '__FILE__' and not val.startswith('..'):
                constants[stmt.targets[0].id] = val
    return constants


def extract(tree, text, path):
    imports = []
    optional = optional_imports(tree)
    file_dir = posixpath.dirname(path) or '.'
    constants = _path_constants(tree, file_dir)
    sys_path_dirs = []
    for node in common.nodes(tree, (ast.Import, ast.ImportFrom, ast.Call)):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append({'level': 0, 'module': alias.name, 'names': [], 'line': node.lineno, 'dynamic': False, 'optional': node in optional})
        elif isinstance(node, ast.ImportFrom):
            imports.append({'level': node.level, 'module': node.module or '', 'names': [n.name for n in node.names], 'line': node.lineno, 'dynamic': False, 'optional': node in optional})
        elif isinstance(node, ast.Call):
            fn = dotted(node.func)
            if fn in ('importlib.import_module', '__import__'):
                value = node.args[0] if node.args else None
                literal = value.value if isinstance(value, ast.Constant) and isinstance(value.value, str) else None
                level = len(literal) - len(literal.lstrip('.')) if literal else 0
                imports.append({'level': level, 'module': literal.lstrip('.') if literal else None, 'names': [], 'line': node.lineno, 'dynamic': True, 'optional': node in optional})
            elif fn in ('sys.path.insert', 'sys.path.append'):
                arg = node.args[1] if fn == 'sys.path.insert' and len(node.args) >= 2 else (node.args[0] if node.args else None)
                resolved = _resolve_path_expr(arg, file_dir, constants) if arg else None
                if resolved and resolved != '__FILE__' and not resolved.startswith('..') and resolved not in sys_path_dirs:
                    sys_path_dirs.append(resolved)
                elif '__DYNAMIC__' not in sys_path_dirs:
                    sys_path_dirs.append('__DYNAMIC__')
            elif fn in ('importlib.util.spec_from_file_location', 'spec_from_file_location', 'importlib.machinery.SourceFileLoader', 'SourceFileLoader'):
                target_expr = node.args[1] if len(node.args) >= 2 else None
                target = _resolve_path_expr(target_expr, file_dir, constants) if target_expr else None
                if target and target != '__FILE__' and not target.startswith('..'):
                    imports.append({'level': 0, 'module': None, 'names': [], 'line': node.lineno, 'dynamic': True, 'optional': node in optional, 'file_target': target})
            elif isinstance(node.func, ast.Attribute) and node.func.attr == 'load_module' or fn == 'load_module':
                target = None
                for arg in node.args:
                    cand = _resolve_path_expr(arg, file_dir, constants)
                    if cand and cand != '__FILE__' and not cand.startswith('..') and ('/' in cand or cand.endswith('.py')):
                        target = cand
                        break
                if target:
                    imports.append({'level': 0, 'module': None, 'names': [], 'line': node.lineno, 'dynamic': True, 'optional': node in optional, 'file_target': target})
    if sys_path_dirs:
        for item in imports:
            item['sys_path_dirs'] = sys_path_dirs
    return imports
