import { useCallback, useEffect } from 'react';

import { defineMessages, useIntl, FormattedMessage } from 'react-intl';

import { PlusIcon } from '@phosphor-icons/react';
import { Helmet } from '@unhead/react/helmet';

import { Column } from '@/mastodon/components/column';
import {
  ColumnHeader,
  ColumnHeaderButton,
  ColumnSettingsMenu,
} from '@/mastodon/components/column_header';
import { MultiColumnMenuItems } from '@/mastodon/components/column_header/multicolumn_settings';
import { openNewComposer } from '@/mastodon/reducers/slices/composer';
import { useAppDispatch } from '@/mastodon/store';
import { addColumn, removeColumn, moveColumn } from 'mastodon/actions/columns';
import { connectDirectStream } from 'mastodon/actions/streaming';
import { expandTimeline } from 'mastodon/actions/timelines';

import StatusListContainer from '../ui/containers/status_list_container';

const messages = defineMessages({
  title: { id: 'column.direct', defaultMessage: 'Private mentions' },
  title_redesign: { id: 'tab_bar.messages', defaultMessage: 'Messages' },
});

interface ColumnBase {
  columnId?: string;
  multiColumn?: boolean;
}

const DirectTimeline: React.FC<ColumnBase> = ({ columnId, multiColumn }) => {
  const intl = useIntl();
  const dispatch = useAppDispatch();
  const pinned = !!columnId;

  const composeNewMessage = useCallback(() => {
    dispatch(openNewComposer({ type: 'message' }));
  }, [dispatch]);

  const handlePin = useCallback(() => {
    if (columnId) {
      dispatch(removeColumn(columnId));
    } else {
      dispatch(addColumn('DIRECT', {}));
    }
  }, [dispatch, columnId]);

  const handleMove = useCallback(
    (dir: number) => {
      dispatch(moveColumn(columnId, dir));
    },
    [dispatch, columnId],
  );

  const handleLoadMore = useCallback(
    (maxId?: string) => {
      void dispatch(
        expandTimeline('direct', '/api/v1/timelines/home', {
          max_id: maxId,
          only_direct: true,
        }),
      );
    },
    [dispatch],
  );

  useEffect(() => {
    void dispatch(
      expandTimeline('direct', '/api/v1/timelines/home', {
        only_direct: true,
      }),
    );

    const disconnect = dispatch(connectDirectStream());

    return () => {
      disconnect();
    };
  }, [dispatch]);

  return (
    <Column
      bindToDocument={!multiColumn}
      label={intl.formatMessage(messages.title)}
    >
      <ColumnHeader
        title={intl.formatMessage(messages.title_redesign)}
        withBackButton={multiColumn && !pinned && 'auto'}
        extraButtons={
          <>
            <ColumnHeaderButton
              showTextOnDesktop
              variant='solid'
              color='accent'
              icon={PlusIcon}
              onClick={composeNewMessage}
            >
              <FormattedMessage id='messages.new' defaultMessage='New' />
            </ColumnHeaderButton>
            {multiColumn && (
              <ColumnSettingsMenu
                labelPrefix={intl.formatMessage(messages.title_redesign)}
              >
                <MultiColumnMenuItems
                  onPin={handlePin}
                  onMove={handleMove}
                  pinned={pinned}
                />
              </ColumnSettingsMenu>
            )}
          </>
        }
      />

      <StatusListContainer
        trackScroll={!pinned}
        scrollKey={`direct_timeline-${columnId}`}
        onLoadMore={handleLoadMore}
        timelineId='direct'
        emptyMessage={
          <FormattedMessage
            id='empty_column.messages'
            defaultMessage="You don't have any messages yet. When you send or receive one, it will show up here."
          />
        }
        bindToDocument={!multiColumn}
      />

      <Helmet>
        <title>{intl.formatMessage(messages.title_redesign)}</title>
        <meta name='robots' content='noindex' />
      </Helmet>
    </Column>
  );
};

// eslint-disable-next-line import/no-default-export
export default DirectTimeline;
