import React from 'react';
import {connect} from 'react-redux';
import PropTypes from 'prop-types';
import {
  openLoadingProject,
  closeLoadingProject,
  openInvalidProjectModal,
  openSettingsModal
} from 'scratch-gui/src/reducers/modals';
import WindowManager from 'scratch-gui/src/addons/window-system/window-manager';
import {
  requestProjectUpload,
  setProjectId,
  defaultProjectId,
  onFetchedProjectData,
  onLoadedProject,
  requestNewProject
} from 'scratch-gui/src/reducers/project-state';
import {
  setFileHandle,
  setUsername,
  setProjectError
} from 'scratch-gui/src/reducers/tw';
import {WrappedFileHandle} from './filesystem-api.js';
import {setStrings} from '../prompt/prompt.js';
import {isRJFilename} from 'scratch-gui/src/lib/rj/constants.js';
import {isOCBFilename} from 'scratch-gui/src/lib/ocb/ocb-constants.js';

let mountedOnce = false;

/**
 * @param {string} filename
 * @returns {string}
 */
const getDefaultProjectTitle = (filename) => {
  const match = filename.match(/([^/\\]+)\.(?:sb[23]?|rj2?|ocb)$/i);
  if (!match) return filename;
  return match[1];
};

const openIframeWindow = (id, title, url, width, height) => {
  const existing = WindowManager.getWindow(id);
  if (existing) {
    existing.show().bringToFront();
    return;
  }
  const win = WindowManager.createWindow({
    id,
    title,
    width,
    height,
    minWidth: 400,
    minHeight: 300
  });
  const iframe = document.createElement('iframe');
  iframe.src = url;
  iframe.style.cssText = 'border:none;display:block;width:100%;height:100%;flex:1;background:var(--ui-modal-background,#fff);';
  win.setContent(iframe);
  win.show();
  if (win.popup) {
    win.popup.addEventListener('message', (e) => {
      if (e.source !== win.popup) {
        window.postMessage(e.data, '*');
      }
    });
  }
};

const handleClickAddonSettings = (search, title) => {
  const hash = typeof search === 'string' && search ? `#${search}` : '';
  openIframeWindow('addonSettings', title || 'Addon Settings', `tw-editor://./addons/addons.html${hash}`, 700, 650);
};

const handleClickNewWindow = () => {
  EditorPreload.openNewWindow();
};

const handleClickPackager = () => {
  EditorPreload.openPackager();
};

const handleClickPrivacy = (title) => {
  const updateCheckerAllowed = EditorPreload.getDesktopSettings().updateCheckerAllowed;
  openIframeWindow('privacyPolicy', title || 'Privacy Policy', `tw-privacy://./privacy.html?updateChecker=${updateCheckerAllowed}`, 700, 650);
};

const handleClickAbout = (title) => {
  const info = EditorPreload.getAboutInfo();
  openIframeWindow('aboutWindow', title || 'About', `tw-about://./about.html?${new URLSearchParams(info)}`, 750, 650);
};

const handleClickSourceCode = () => {
  window.open('https://github.com/remixwarp');
};

const securityManager = {
  // Everything not specified here falls back to the scratch-gui security manager

  // Managed by Electron main process:
  canReadClipboard: () => true,
  canNotify: () => true,

  // Does not work in Electron:
  canGeolocate: () => false
};

const USERNAME_KEY = 'tw:username';
const DEFAULT_USERNAME = 'player';

const DesktopHOC = function (WrappedComponent) {
  class DesktopComponent extends React.Component {
    constructor (props) {
      super(props);
      this.state = {
        title: ''
      };
      this.handleUpdateProjectTitle = this.handleUpdateProjectTitle.bind(this);
      this.handleWindowMessage = this.handleWindowMessage.bind(this);

      // Changing locale always re-mounts this component
      const stateFromMain = EditorPreload.setLocale(this.props.locale);
      this.messages = stateFromMain.strings;
      setStrings({
        ok: this.messages['prompt.ok'],
        cancel: this.messages['prompt.cancel']
      });

      const storedUsername = localStorage.getItem(USERNAME_KEY);
      if (typeof storedUsername === 'string') {
        this.props.onSetReduxUsername(storedUsername);
      } else {
        this.props.onSetReduxUsername(DEFAULT_USERNAME);
      }
    }
    componentDidMount () {
      window.addEventListener('message', this.handleWindowMessage);

      EditorPreload.setExportForPackager(() => this.props.vm.saveProjectSb3('arraybuffer')
        .then((buffer) => ({
          name: this.state.title,
          data: buffer
        })));

      // This component is re-mounted when the locale changes, but we only want to load
      // the initial project once.
      if (mountedOnce) {
        return;
      }
      mountedOnce = true;

      this.props.onLoadingStarted();
      (async () => {
        // Note that 0 is a valid ID and does mean there is a file open
        const id = await EditorPreload.getInitialFile();
        if (id === null) {
          this.props.onHasInitialProject(false, this.props.loadingState);
          this.props.onLoadingCompleted();
          return;
        }

        this.props.onHasInitialProject(true, this.props.loadingState);
        const {name, type, data} = await EditorPreload.getFile(id);

        if (isRJFilename(name)) {
          // .rj / .rj2 是 RemixWarp 的分片式作品格式（zip + manifest.json + 多个分片），
          // 必须用专用反序列化器装载。若直接交给 vm.loadProject，它会被当成 sb3 zip
          // 去找 project.json，从而报
          // "Failed to unzip and extract project.json ... missing project or sprite json"。
          // Web 端「通过编辑器打开」走 sb-file-uploader-hoc.jsx，那里做了同样的判断，
          // 所以只有双击/命令行这类走本文件的路径才会踩到。
          // loadRJIntoVMProgressive 内部按 manifest.format 自动区分：
          //   .rj  = JSON 分片（Worker 并行读取）；
          //   .rj2 = XML 分片（主线程 DOMParser 还原成积木）。
          const {loadRJIntoVMProgressive} = await import('scratch-gui/src/lib/rj/rj-lazy-loader.js');
          await loadRJIntoVMProgressive(this.props.vm, data);
        } else if (isOCBFilename(name)) {
          // .ocb 是 OcbEditor 原生作品包（zip + project.json + Sprite/Code/*.json），
          // 不能直接交给 vm.loadProject（会当成 sb3 去找 project.json 后结构不匹配而报错）。
          // loadOCBIntoVM 内部解包 → 积木四层映射 → 标准 sb3 → vm.loadProject，
          // 与 Web 端 sb-file-uploader-hoc.jsx 的 .ocb 分支走同一套转换。
          const {loadOCBIntoVM} = await import('scratch-gui/src/lib/ocb/index.js');
          await loadOCBIntoVM(this.props.vm, data);
        } else {
          await this.props.vm.loadProject(data);
        }
        this.props.onLoadingCompleted();
        this.props.onLoadedProject(this.props.loadingState, true);

        const title = getDefaultProjectTitle(name);
        if (title) {
          this.setState({
            title
          });
        }

        if (type === 'file' && (name.endsWith('.sb3') || isOCBFilename(name))) {
          this.props.onSetFileHandle(new WrappedFileHandle(id, name));
        }
      })().catch(error => {
        console.error(error);

        this.props.onShowErrorModal(error);
        this.props.onLoadingCompleted();
        this.props.onLoadedProject(this.props.loadingState, false);
        this.props.onHasInitialProject(false, this.props.loadingState);
        this.props.onRequestNewProject();
      });
    }
    componentDidUpdate (prevProps, prevState) {
      if (this.props.projectChanged !== prevProps.projectChanged) {
        EditorPreload.setChanged(this.props.projectChanged);
      }

      if (this.state.title !== prevState.title) {
        document.title = this.state.title;
      }

      if (this.props.fileHandle !== prevProps.fileHandle) {
        if (this.props.fileHandle) {
          EditorPreload.openedFile(this.props.fileHandle.id);
        } else {
          EditorPreload.closedFile();
        }
      }

      if (this.props.reduxUsername !== prevProps.reduxUsername) {
        localStorage.setItem(USERNAME_KEY, this.props.reduxUsername);
      }

      if (this.props.isFullScreen !== prevProps.isFullScreen) {
        EditorPreload.setIsFullScreen(this.props.isFullScreen);
      }
    }
    componentWillUnmount () {
      window.removeEventListener('message', this.handleWindowMessage);
    }
    handleWindowMessage (e) {
      if (e.data && typeof e.data.mwExportAddonSettings === 'string') {
        EditorPreload.exportAddonSettings(e.data.mwExportAddonSettings);
        return;
      }
      const what = e.data && e.data.mwOpenWindow;
      if (what === 'settings') {
        this.props.onOpenSettingsModal();
      } else if (what === 'about') {
        handleClickAbout(this.messages['about'].replace('{APP_NAME}', EditorPreload.getAboutInfo().appName));
      } else if (what === 'addons') {
        handleClickAddonSettings(null, this.messages['addon-settings']);
      } else if (what === 'privacy') {
        handleClickPrivacy(this.messages['privacy-policy']);
      }
    }
    handleUpdateProjectTitle (newTitle) {
      this.setState({
        title: newTitle
      });
    }
    render() {
      const {
        locale,
        loadingState,
        projectChanged,
        fileHandle,
        reduxUsername,
        onFetchedInitialProjectData,
        onHasInitialProject,
        onLoadedProject,
        onLoadingCompleted,
        onLoadingStarted,
        onRequestNewProject,
        onSetFileHandle,
        onSetReduxUsername,
        onShowErrorModal,
        onOpenSettingsModal,
        vm,
        ...props
      } = this.props;
      return (
        <WrappedComponent
          projectTitle={this.state.title}
          onUpdateProjectTitle={this.handleUpdateProjectTitle}
          onClickAddonSettings={(search) => handleClickAddonSettings(search, this.messages['addon-settings'])}
          onClickNewWindow={handleClickNewWindow}
          onClickPackager={handleClickPackager}
          onClickAbout={[
            {
              title: this.messages['in-app-about.privacy'],
              onClick: () => handleClickPrivacy(this.messages['privacy-policy']),
              icon: 'shield'
            },
            {
              title: this.messages['in-app-about.about'],
              onClick: () => handleClickAbout(this.messages['about'].replace('{APP_NAME}', EditorPreload.getAboutInfo().appName)),
              icon: 'info'
            },
            {
              title: this.messages['in-app-about.source-code'],
              onClick: handleClickSourceCode,
              icon: 'code'
            },
          ]}
          securityManager={securityManager}
          {...props}
        />
      );
    }
  }

  DesktopComponent.propTypes = {
    locale: PropTypes.string.isRequired,
    loadingState: PropTypes.string.isRequired,
    projectChanged: PropTypes.bool.isRequired,
    fileHandle: PropTypes.shape({
      id: PropTypes.string.isRequired
    }),
    isFullScreen: PropTypes.bool.isRequired,
    reduxUsername: PropTypes.string.isRequired,
    onFetchedInitialProjectData: PropTypes.func.isRequired,
    onHasInitialProject: PropTypes.func.isRequired,
    onLoadedProject: PropTypes.func.isRequired,
    onLoadingCompleted: PropTypes.func.isRequired,
    onLoadingStarted: PropTypes.func.isRequired,
    onRequestNewProject: PropTypes.func.isRequired,
    onSetFileHandle: PropTypes.func.isRequired,
    onSetReduxUsername: PropTypes.func.isRequired,
    onShowErrorModal: PropTypes.func.isRequired,
    onOpenSettingsModal: PropTypes.func.isRequired,
    vm: PropTypes.shape({
      loadProject: PropTypes.func.isRequired
    }).isRequired
  };

  const mapStateToProps = state => ({
    locale: state.locales.locale,
    loadingState: state.scratchGui.projectState.loadingState,
    isFullScreen: state.scratchGui.mode.isFullScreen,
    projectChanged: state.scratchGui.projectChanged,
    fileHandle: state.scratchGui.tw.fileHandle,
    reduxUsername: state.scratchGui.tw.username,
    vm: state.scratchGui.vm
  });

  const mapDispatchToProps = dispatch => ({
    onLoadingStarted: () => dispatch(openLoadingProject()),
    onLoadingCompleted: () => dispatch(closeLoadingProject()),
    onHasInitialProject: (hasInitialProject, loadingState) => {
      if (hasInitialProject) {
        return dispatch(requestProjectUpload(loadingState));
      }
      return dispatch(setProjectId(defaultProjectId));
    },
    onFetchedInitialProjectData: (projectData, loadingState) => dispatch(onFetchedProjectData(projectData, loadingState)),
    onLoadedProject: (loadingState, loadSuccess) => {
      return dispatch(onLoadedProject(loadingState, /* canSave */ false, loadSuccess));
    },
    onRequestNewProject: () => dispatch(requestNewProject(false)),
    onSetFileHandle: fileHandle => dispatch(setFileHandle(fileHandle)),
    onSetReduxUsername: username => dispatch(setUsername(username)),
    onShowErrorModal: error => {
      dispatch(setProjectError(error));
      dispatch(openInvalidProjectModal());
    },
    onOpenSettingsModal: () => dispatch(openSettingsModal())
  });

  return connect(
    mapStateToProps,
    mapDispatchToProps
  )(DesktopComponent);
};

export default DesktopHOC;
